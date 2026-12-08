/**
 * 收信主拍的驱动源：dsh-timer 的 `email.poll.tick` 优先，拿不到就自己数分钟。
 *
 * 背景（第五刀批 2）：收信轮询原来是一个自己起的 `ctx.interval`。改由 dsh-timer
 * 按规则 `email.poll`（every 900000ms，`catchUp: skip`）发布 volatile tick，插件
 * 订阅它来跑这一拍。定时器不能一刀删掉——注册没成功、timer 没挂、tick 中途断流，
 * 都得退回它，否则邮件会静默地再也不收。
 *
 * 四条降级路径，都不能让收信停摆：
 *
 * - `schedule` 服务不在（dsh-timer 没挂、或还没 apply）：保留自己的定时器，每次
 *   reconcile（每拍都调）再探一次——它中途出现就切过去。
 * - 注册被拒（EV-006：topic 没在 events 注册表里；BAD_RULE / DUP_RULE_ID 同理）：
 *   保留自己的定时器，冷却一段时间再试，别每拍刷一行 warn。
 * - 服务中途消失（events 或 schedule 被撤）：当场退回自己的定时器并 warn。
 * - tick 断流（dsh-timer 停了、events 没了、规则被撤了）：watchdog 按「三个周期
 *   没收到 tick」判死，退订 + 注销规则 + 恢复自己的定时器并 warn。
 *
 * 两把锁：
 *
 * - 拍子不并发：`busy` 是唯一的闸，定时器和订阅共用；上一拍没跑完，这一拍让路。
 * - 换源幂等：订阅只有一份（`subscription`）、规则只注册一次（`ruleRegistered`）、
 *   重复 reconcile 不会变成两路同时驱动。
 *
 * 业务逻辑全在 `run` 里，这个文件只管「谁把拍子敲下来」。
 */

/** 兜底拍长 15 分钟：调用方没给 periodMs 时才用；实际周期由配置 pollMinutes 决定（代码默认 0，本仓配 10）。 */
const PERIOD_MS = 15 * 60 * 1000;

/**
 * 事件类型注册项。volatile：tick 是「到点了」的信号，不是业务数据，不该在
 * 事件表里留行，也不需要重放。
 */
export const POLL_EVENT_DEF = Object.freeze({
  name: 'email.poll.tick',
  version: 1,
  durability: 'volatile',
  payloadSchema: (payload) => {
    const tick = payload;
    return (
      typeof tick?.name === 'string' &&
      typeof tick?.firedAt === 'string' &&
      typeof tick?.periodKey === 'string'
    );
  },
});

/** 真时钟：watchdog 用；interval 的句柄 unref 掉，别拽着进程不放。 */
export const realClock = {
  now: () => new Date(),
  setInterval(fn, ms) {
    const handle = setInterval(fn, ms);
    if (typeof handle?.unref === 'function') handle.unref();
    return handle;
  },
  clearInterval(handle) {
    clearInterval(handle);
  },
};

/** tick 断流判定：这么多拍没来就认死。 */
const STALL_FACTOR = 3;
/** 注册/订阅失败后的冷却：半小时，别每拍都撞一次同一堵墙。 */
const RETRY_MS = 30 * 60 * 1000;

/**
 * 「没有 schedule」分三种原因说，别都写成「dsh-timer 未挂」把排障带错方向：
 * 尚未就绪 / 已就绪但本插件没拿到句柄 / 规则被撤。文案跟其它插件逐字一致。
 */
const SCHEDULE_ABSENT = Object.freeze({
  notReady: 'schedule 服务尚未就绪（dsh-timer 未挂或还没 apply）',
  noHandle: 'schedule 服务已就绪过，但本插件没拿到句柄（inject/ctx.get 未生效，或服务正在重载）',
  ruleRevoked: 'schedule 规则被撤（曾注册成功，现不在规则表里）',
});

function scheduleAbsentReason(seenInstance) {
  return seenInstance ? SCHEDULE_ABSENT.noHandle : SCHEDULE_ABSENT.notReady;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error) {
  const code = error?.code;
  return typeof code === 'string' && code ? code : 'ERR';
}

/**
 * @param {{
 *   run: (source: 'interval'|'tick', payload?: unknown) => unknown,
 *   events: () => object|undefined,
 *   schedule: () => object|undefined,
 *   periodMs?: number,
 *   clock?: typeof realClock,
 *   info?: (message: string) => void,
 *   warn?: (message: string) => void,
 * }} options
 */
export function createPollDriver(options) {
  const { run, events, schedule } = options;
  const periodMs = Number(options.periodMs) > 0 ? Number(options.periodMs) : PERIOD_MS;
  const clock = options.clock ?? realClock;
  const info = options.info ?? (() => {});
  const warn = options.warn ?? (() => {});
  const stallMs = periodMs * STALL_FACTOR;
  const topic = POLL_EVENT_DEF.name;
  const ruleId = 'email.poll';
  const subscriberId = 'dsh-email.poll';

  let mode = 'interval';
  let intervalHandle;
  let subscription;
  let ruleRegistered = false;
  let lastTickAt = 0;
  /** 上一拍的 periodKey：同一拍重复投递就跳过，别把一次同步跑两遍。 */
  let lastPeriodKey = '';
  /** 业务那一拍还在跑：让路，别两路并发同步同一个库。 */
  let busy = false;
  let retryAt = 0;
  /** 上次看到的 schedule 服务实例：换实例等于规则全丢，得在新实例上重挂。 */
  let scheduleSeen;
  /** 「schedule 不在」只播报一次，服务出现过再消失时重新播报。 */
  let absentAnnounced = false;
  /** 「events 不在」同理：不刷屏，服务出现过再消失时重新播报。 */
  let eventsAnnounced = false;
  let watchdog;
  let stopped = false;

  function now() {
    return clock.now().getTime();
  }

  function startInterval() {
    if (stopped || intervalHandle !== undefined) return;
    intervalHandle = clock.setInterval(() => {
      // 每拍先探源：schedule 比本插件晚 apply 时，靠这一眼在下一拍就切过去，
      // 而不是干等注册成功才切换。
      reconcile();
      if (mode !== 'interval' || stopped) return;
      fire('interval');
    }, periodMs);
  }

  function stopInterval() {
    if (intervalHandle === undefined) return;
    clock.clearInterval(intervalHandle);
    intervalHandle = undefined;
  }

  function dropSubscription() {
    const sub = subscription;
    if (!sub) return false;
    subscription = undefined;
    try {
      sub.stop?.();
    } catch (error) {
      warn(`dsh-email: 退订 ${topic} 失败：${messageOf(error)}`);
    }
    return true;
  }

  function dropRule() {
    if (!ruleRegistered) return;
    ruleRegistered = false;
    const service = schedule();
    if (!service) return;
    try {
      service.unregister(ruleId);
    } catch (error) {
      warn(`dsh-email: 注销规则 ${ruleId} 失败：${messageOf(error)}`);
    }
  }

  function stopWatchdog() {
    if (watchdog === undefined) return;
    clock.clearInterval(watchdog);
    watchdog = undefined;
  }

  function startWatchdog() {
    stopWatchdog();
    watchdog = clock.setInterval(() => {
      if (stopped || mode !== 'tick') return;
      const idle = now() - lastTickAt;
      if (idle < stallMs) return;
      // 断流不是「少跑一拍」而是「再也不会收信」：必须当场把驱动源换回来。
      fallback(`dsh-email: ${topic} 断流，${Math.round(idle / 60_000)} 分钟没收到 tick`);
    }, periodMs);
  }

  function switchToTick() {
    mode = 'tick';
    lastTickAt = now();
    stopInterval();
    startWatchdog();
    info(
      `dsh-email: 收信主拍由 ${topic} 驱动（规则 ${ruleId}，every ${periodMs}ms，catchUp=skip），自己的定时器已停`,
    );
  }

  /** 降级：退回自己的定时器，并说明原因。只在 tick 模式下有意义。 */
  function fallback(reason) {
    if (mode !== 'tick' || stopped) return;
    stopWatchdog();
    dropSubscription();
    dropRule();
    mode = 'interval';
    retryAt = now() + RETRY_MS;
    startInterval();
    warn(`${reason}，收信恢复自己的 ${Math.round(periodMs / 60_000)} 分钟定时器`);
  }

  function ensureSubscription(service) {
    if (subscription) return true;
    try {
      service.defineEvent(POLL_EVENT_DEF);
    } catch (error) {
      // 重复注册（热重载、上一份 fiber 已注册过）不算失败：注册表里查得到就行。
      if (service.registry?.get?.(topic) === undefined) {
        warn(
          `dsh-email: 注册事件类型 ${topic} 失败（${codeOf(error)}）：${messageOf(error)}，收信仍由自己的定时器驱动`,
        );
        return false;
      }
    }
    try {
      const sub = service.subscribe(
        topic,
        (event) => {
          handleTick(event?.payload);
          return undefined;
        },
        { subscriberId, replay: { mode: 'none' } },
      );
      if (!sub || typeof sub.stop !== 'function') {
        warn(`dsh-email: 订阅 ${topic} 没拿到 stop()，收信仍由自己的定时器驱动`);
        return false;
      }
      subscription = sub;
      info(`dsh-email: 已订阅 ${topic}（volatile，不落事件表）`);
      return true;
    } catch (error) {
      warn(`dsh-email: 订阅 ${topic} 失败：${messageOf(error)}，收信仍由自己的定时器驱动`);
      return false;
    }
  }

  function registerRule(service, announce) {
    try {
      service.register({
        id: ruleId,
        every: periodMs,
        topic,
        catchUp: 'skip',
      });
      ruleRegistered = true;
      if (typeof announce === 'function') announce();
      return true;
    } catch (error) {
      ruleRegistered = false;
      retryAt = now() + RETRY_MS;
      warn(
        `dsh-email: 注册规则 ${ruleId} 失败（${codeOf(error)}）：${messageOf(error)}，收信仍由自己的定时器驱动`,
      );
      return false;
    }
  }

  function handleTick(payload) {
    if (stopped) return;
    // 先记时间：让路的那一拍也算「流还活着」，否则 watchdog 会误判断流。
    lastTickAt = now();
    const key = typeof payload?.periodKey === 'string' ? payload.periodKey : '';
    if (key && key === lastPeriodKey) {
      info(`dsh-email: 周期 ${key} 的 tick 重复，这一拍跳过`);
      return;
    }
    if (key) lastPeriodKey = key;
    fire('tick', payload);
    reconcile();
  }

  /** 敲一拍：busy 闸是唯一的闸，同步抛错和异步 reject 都只 warn。 */
  function fire(source, payload) {
    if (stopped || busy) return;
    busy = true;
    let result;
    try {
      result = run(source, payload);
    } catch (error) {
      busy = false;
      warn(`dsh-email: 收信这一拍抛错：${messageOf(error)}`);
      return;
    }
    if (result && typeof result.then === 'function') {
      result
        .catch((error) => warn(`dsh-email: 收信这一拍抛错：${messageOf(error)}`))
        .finally(() => {
          busy = false;
        });
      return;
    }
    busy = false;
  }

  function reconcile() {
    if (stopped) return;

    const eventsService = events();
    if (!eventsService) {
      const had = dropSubscription();
      if (mode === 'tick') {
        fallback('dsh-email: events 服务不在了');
      } else if (!eventsAnnounced) {
        eventsAnnounced = true;
        info('dsh-email: 没有 events 服务，收信由自己的定时器驱动（tick 订阅等它出现再挂）');
      } else if (had) {
        warn('dsh-email: events 服务不在了，收信仍由自己的定时器驱动');
      }
      return;
    }
    eventsAnnounced = false;

    if (!ensureSubscription(eventsService)) return;

    const scheduleService = schedule();
    if (!scheduleService) {
      if (mode === 'tick') {
        fallback('dsh-email: schedule 服务不在了');
      } else if (!absentAnnounced) {
        absentAnnounced = true;
        warn(`dsh-email: ${scheduleAbsentReason(scheduleSeen !== undefined)}，收信由自己的定时器驱动，等服务出现再切换`);
      }
      return;
    }

    if (scheduleService !== scheduleSeen) {
      // 新实例（装上、重启、热重载）：旧规则跟着旧实例没了，得重挂。
      if (scheduleSeen !== undefined) info('dsh-email: schedule 服务换了实例，规则在新实例上重挂');
      scheduleSeen = scheduleService;
      ruleRegistered = false;
      retryAt = 0;
      absentAnnounced = false;
    }

    if (mode === 'tick' && ruleRegistered) return;

    if (now() < retryAt) return;

    if (mode === 'tick') {
      // 已经在 tick 模式但规则丢了（比如被谁 unregister 掉）：重挂，不换源。
      info(`dsh-email: ${SCHEDULE_ABSENT.ruleRevoked}，重挂规则 ${ruleId}`);
      registerRule(scheduleService, () => info(`dsh-email: 规则 ${ruleId} 已重挂`));
      return;
    }

    registerRule(scheduleService, () => switchToTick());
  }

  /**
   * `internal/service` 事件入口：schedule 就绪/销毁。
   *
   * 就绪（value 非空）返回 true，调用方接着 reconcile——路径和「每拍轮询探到
   * 服务」完全一样，换实例重挂的判定也复用 scheduleSeen。
   *
   * 销毁（value 为空）只清缓存标记：别在这里 reconcile，那会走 fallback 起
   * 定时器，服务马上要再来，纯属无意义往返加噪音；等真断流由 watchdog 判死。
   *
   * @param {string} name
   * @param {unknown} value
   * @returns {boolean} 是否该接着 reconcile
   */
  function noteServiceEvent(name, value) {
    if (name !== 'schedule') return false;
    if (value) return true;
    scheduleSeen = undefined;
    ruleRegistered = false;
    absentAnnounced = false;
    return false;
  }

  return {
    reconcile,
    noteServiceEvent,
    /**
     * 起自己的定时器并探一次源。由 `ctx.effect` 调用，清理走 dispose。
     */
    start() {
      if (stopped) return;
      startInterval();
      reconcile();
    },
    mode: () => mode,
    status: () => ({
      mode,
      subscribed: subscription !== undefined,
      registered: ruleRegistered,
      lastTickAt,
      lastPeriodKey,
      busy,
    }),
    dispose() {
      if (stopped) return;
      stopped = true;
      stopWatchdog();
      stopInterval();
      dropSubscription();
      dropRule();
      mode = 'interval';
    },
  };
}

/**
 * 挂 `internal/service` 监听：schedule 就绪就重挂规则，不用等下一拍轮询。
 *
 * ⚠ 回调整只包 try/catch，这条是硬要求：dsh-events 的 emit 是
 * `dispatch(...).map(cb => cb(...args))`，没有 try/catch，监听器抛错会冒到
 * timer 的 provide/effect，可能把 timer 的 apply 弄挂。catch 里只 warn，绝不 rethrow。
 *
 * @param {{ on: (event: string, listener: (...args: any[]) => unknown) => () => void }} ctx
 * @param {{ noteServiceEvent: (name: string, value: unknown) => boolean, reconcile: () => void }} driver
 * @param {{ warn?: (message: string) => void }} [options]
 * @returns {() => void} 摘监听
 */
export function attachServiceWatch(ctx, driver, options = {}) {
  const warn = options.warn ?? (() => {});
  const off = ctx.on('internal/service', (name, value) => {
    try {
      if (name !== 'schedule') return;
      if (!driver.noteServiceEvent(name, value)) return;
      driver.reconcile();
    } catch (error) {
      warn(`dsh-email: internal/service 监听处理失败（name=${String(name)}）：${messageOf(error)}`);
    }
  });
  return () => {
    try {
      off?.();
    } catch (error) {
      warn(`dsh-email: 摘 internal/service 监听失败：${messageOf(error)}`);
    }
  };
}
