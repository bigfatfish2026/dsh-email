/**
 * 收信主拍驱动源的单测：正常订阅驱动 + 四类降级 + 幂等。
 *
 *   · schedule 服务不在；
 *   · 注册被拒（EV-006）；
 *   · 服务中途消失（events / schedule 被撤）；
 *   · tick 断流 3 拍；
 *   · internal/service 就绪重挂、销毁清标记；
 *   · 同一拍重复 tick 幂等。
 * 每一条都必须回落到自己的定时器并 warn，不能静默停摆，也不能两路同时驱动。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POLL_EVENT_DEF,
  attachServiceWatch,
  createPollDriver,
} from '../lib/poll-driver.js';

const T0 = Date.parse('2026-11-09T12:00:00+08:00');
const PERIOD = 15 * 60 * 1000;

function fakeClock(start = T0) {
  let now = start;
  const intervals = new Map();
  let seq = 0;
  return {
    now: () => new Date(now),
    setInterval(fn) {
      const id = ++seq;
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    advance(ms) {
      now += ms;
    },
    intervalCount: () => intervals.size,
    fireIntervals() {
      for (const fn of [...intervals.values()]) fn();
    },
  };
}

function fakeEvents() {
  const defs = new Map();
  const subs = new Set();
  const calls = { define: [], subscribe: [] };
  return {
    calls,
    defineEvent(def) {
      calls.define.push(def);
      defs.set(def.name, def);
      return def;
    },
    registry: {
      get: (name) => defs.get(name),
      has: (name) => defs.has(name),
    },
    subscribe(pattern, handler, opts) {
      calls.subscribe.push({ pattern, opts });
      const sub = {
        pattern,
        stopped: false,
        stop() {
          sub.stopped = true;
          subs.delete(sub);
        },
      };
      sub.handler = handler;
      subs.add(sub);
      return sub;
    },
    deliver(payload) {
      for (const sub of [...subs]) sub.handler({ payload });
    },
    count: () => subs.size,
  };
}

function fakeSchedule({ failCode } = {}) {
  const rules = new Map();
  const calls = { register: [], unregister: [] };
  return {
    rules,
    calls,
    register(def) {
      calls.register.push(def);
      if (failCode) {
        const error = new Error(failCode === 'EV-006' ? '定时规则引用了未注册的 topic' : '注册失败');
        error.code = failCode;
        throw error;
      }
      if (rules.has(def.id)) {
        const error = new Error('id 重复');
        error.code = 'DUP_RULE_ID';
        throw error;
      }
      rules.set(def.id, def);
      return { id: def.id, topic: def.topic };
    },
    unregister(id) {
      calls.unregister.push(id);
      return rules.delete(id);
    },
  };
}

function makeDriver({ clock = fakeClock(), events, schedule, periodMs = PERIOD, run } = {}) {
  const runs = [];
  const warns = [];
  const infos = [];
  const eventsService = events === undefined ? fakeEvents() : events;
  const scheduleService = schedule === undefined ? fakeSchedule() : schedule;
  const driver = createPollDriver({
    run:
      run ??
      ((source, payload) => {
        runs.push({ source, payload });
        return undefined;
      }),
    events: () => (typeof eventsService === 'function' ? eventsService() : eventsService),
    schedule: () => (typeof scheduleService === 'function' ? scheduleService() : scheduleService),
    periodMs,
    clock,
    info: (message) => infos.push(message),
    warn: (message) => warns.push(message),
  });
  return { driver, runs, warns, infos, clock, eventsService, scheduleService };
}

const tickPayload = (key = 'email.poll.every900s.1762704000') => ({
  name: 'email.poll.tick',
  firedAt: '2026-11-09T12:00:00+08:00',
  periodKey: key,
});

test('事件类型：volatile、version 1、payload 三个字段都要字符串', () => {
  assert.equal(POLL_EVENT_DEF.name, 'email.poll.tick');
  assert.equal(POLL_EVENT_DEF.version, 1);
  assert.equal(POLL_EVENT_DEF.durability, 'volatile');
  const ok = tickPayload();
  assert.equal(POLL_EVENT_DEF.payloadSchema(ok), true);
  assert.equal(POLL_EVENT_DEF.payloadSchema({ ...ok, periodKey: undefined }), false);
  assert.equal(POLL_EVENT_DEF.payloadSchema({ ...ok, firedAt: 1 }), false);
  assert.equal(POLL_EVENT_DEF.payloadSchema(undefined), false);
});

test('正常路径：defineEvent → subscribe → register，注册成功才停自己的定时器', () => {
  const events = fakeEvents();
  const schedule = fakeSchedule();
  const { driver, warns } = makeDriver({ events, schedule });

  driver.start();
  driver.reconcile(); // 幂等：不许挂第二份订阅/规则

  assert.equal(events.calls.define.length, 1);
  assert.deepEqual(events.calls.subscribe.map((one) => one.pattern), ['email.poll.tick']);
  assert.equal(events.calls.subscribe[0].opts.subscriberId, 'dsh-email.poll');
  assert.deepEqual(events.calls.subscribe[0].opts.replay, { mode: 'none' });
  assert.equal(schedule.calls.register.length, 1);
  assert.deepEqual(schedule.calls.register[0], {
    id: 'email.poll',
    every: PERIOD,
    topic: 'email.poll.tick',
    catchUp: 'skip',
  });
  assert.equal(driver.mode(), 'tick');
  assert.equal(driver.status().subscribed, true);
  assert.equal(driver.status().registered, true);
  assert.deepEqual(warns, []);
});

test('降级一：schedule 服务不在，保留自己的定时器，只播报一次，到拍照样收信', () => {
  const events = fakeEvents();
  const { driver, runs, warns, clock } = makeDriver({ events, schedule: () => undefined });

  driver.start();
  driver.reconcile();

  assert.equal(driver.mode(), 'interval');
  assert.equal(events.count(), 1, '订阅可以先挂着，等 schedule 出现');
  assert.equal(warns.length, 1, '同一件事只播报一次，别刷屏');
  assert.match(warns[0], /schedule 服务尚未就绪/);

  clock.advance(PERIOD);
  clock.fireIntervals();
  assert.equal(runs.length, 1, '降级后自己的定时器要真敲拍');
  assert.equal(runs[0].source, 'interval');
});

test('降级一续：schedule 服务中途出现，下一拍轮询就切过去', () => {
  let scheduleService;
  const events = fakeEvents();
  const { driver, clock, runs } = makeDriver({ events, schedule: () => scheduleService });
  driver.start();
  assert.equal(driver.mode(), 'interval');

  scheduleService = fakeSchedule();
  clock.advance(PERIOD);
  clock.fireIntervals(); // 这一拍先探源，切到 tick 后不再跑真拍

  assert.equal(driver.mode(), 'tick');
  assert.equal(scheduleService.rules.has('email.poll'), true);
  assert.equal(runs.length, 0, '切换那一拍不该同时跑业务');
});

test('降级二：注册抛 EV-006，保留自己的定时器并 warn，冷却期内不重试', () => {
  const events = fakeEvents();
  const schedule = fakeSchedule({ failCode: 'EV-006' });
  const { driver, warns, clock } = makeDriver({ events, schedule });

  driver.start();
  assert.equal(driver.mode(), 'interval');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /EV-006/);

  driver.reconcile();
  assert.equal(schedule.calls.register.length, 1, '冷却期内别再撞同一堵墙');

  clock.advance(31 * 60 * 1000);
  driver.reconcile();
  assert.equal(schedule.calls.register.length, 2, '冷却过了要再试一次');
});

test('降级三：tick 模式下 schedule 服务中途消失，退回自己的定时器并退订 + 注销', () => {
  let scheduleService = fakeSchedule();
  const events = fakeEvents();
  const { driver, warns, clock, runs } = makeDriver({ events, schedule: () => scheduleService });
  driver.start();
  assert.equal(driver.mode(), 'tick');

  scheduleService = undefined;
  clock.advance(1000);
  events.deliver(tickPayload());

  assert.equal(driver.mode(), 'interval');
  assert.equal(events.count(), 0, '退订要真退掉');
  assert.match(warns.at(-1), /schedule 服务不在了/);
  assert.match(warns.at(-1), /恢复自己的/);
  assert.equal(runs.length, 1, '消失前那一拍 tick 照跑');
});

test('降级三续：events 服务中途消失，同样退回自己的定时器', () => {
  let eventsService = fakeEvents();
  const schedule = fakeSchedule();
  const { driver, warns } = makeDriver({ events: () => eventsService, schedule });
  driver.start();
  assert.equal(driver.mode(), 'tick');

  eventsService = undefined;
  driver.reconcile();
  assert.equal(driver.mode(), 'interval');
  assert.match(warns.at(-1), /events 服务不在了/);
});

test('internal/service 就绪：schedule 一出现就重挂规则，不用等下一拍', () => {
  let scheduleService;
  const events = fakeEvents();
  const { driver } = makeDriver({ events, schedule: () => scheduleService });
  driver.start();
  assert.equal(driver.mode(), 'interval');

  scheduleService = fakeSchedule();

  // 直接喂 driver 的入口，等价于监听器收到事件后的处理
  assert.equal(driver.noteServiceEvent('schedule', scheduleService), true);
  driver.reconcile();

  assert.equal(driver.mode(), 'tick');
  assert.equal(scheduleService.rules.has('email.poll'), true);
});

test('internal/service 销毁：清掉注册标记，等服务回来重挂，不切源不吵', () => {
  const schedule = fakeSchedule();
  const events = fakeEvents();
  const { driver, warns } = makeDriver({ events, schedule });
  driver.start();
  assert.equal(driver.mode(), 'tick');
  const before = warns.length;

  assert.equal(driver.noteServiceEvent('schedule', undefined), false);
  assert.equal(driver.mode(), 'tick', '销毁事件不切源，等 ticking 自己来');
  assert.equal(driver.status().registered, false);
  assert.equal(warns.length, before, '销毁事件不刷 warn');

  // 服务回来（同实例）：重挂规则，不换源
  driver.reconcile();
  assert.equal(driver.mode(), 'tick');
  assert.equal(schedule.rules.has('email.poll'), true);
});

test('降级四：tick 断流 3 拍，退订 + 注销 + 恢复自己的定时器并 warn', () => {
  const schedule = fakeSchedule();
  const events = fakeEvents();
  const { driver, warns, clock, runs } = makeDriver({ events, schedule });
  driver.start();
  assert.equal(driver.mode(), 'tick');
  assert.equal(schedule.rules.has('email.poll'), true);

  clock.advance(2 * PERIOD);
  clock.fireIntervals();
  assert.equal(driver.mode(), 'tick', '才两拍，还没到断流线');

  clock.advance(PERIOD);
  clock.fireIntervals();
  assert.equal(driver.mode(), 'interval');
  assert.equal(events.count(), 0, '断流要退订，别留一份收不到东西的订阅');
  assert.deepEqual(schedule.calls.unregister, ['email.poll'], '断流要把规则也撤了');
  assert.match(warns.at(-1), /断流/);
  assert.match(warns.at(-1), /恢复自己的/);
  assert.equal(clock.intervalCount(), 1, '业务定时器起来了，watchdog 已停');

  clock.advance(PERIOD);
  clock.fireIntervals();
  assert.equal(runs.length, 1, '回落之后到拍真收信，不静默');
});

test('幂等：同一拍重复 tick 只跑一次', () => {
  const events = fakeEvents();
  const { driver, runs } = makeDriver({ events });
  driver.start();
  assert.equal(driver.mode(), 'tick');

  events.deliver(tickPayload('k1'));
  events.deliver(tickPayload('k1'));
  assert.equal(runs.length, 1);

  events.deliver(tickPayload('k2'));
  assert.equal(runs.length, 2, '下一拍照跑');
});

test('并发闸：上一拍没跑完，这一拍让路', async () => {
  const events = fakeEvents();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { driver, runs } = makeDriver({
    events,
    run: (source, payload) => {
      runs.push({ source, payload });
      return gate;
    },
  });
  driver.start();

  events.deliver(tickPayload('k1'));
  events.deliver(tickPayload('k2'));
  assert.equal(runs.length, 1, 'busy 闸要挡住第二拍');
  release();
  await gate;
  await new Promise((resolve) => setImmediate(resolve));
  events.deliver(tickPayload('k3'));
  assert.equal(runs.length, 2, '上一拍收尾后能继续跑');
});

test('watch 监听器：抛错只 warn，不往外冒', () => {
  const warns = [];
  const listeners = [];
  const ctx = {
    on(event, listener) {
      listeners.push({ event, listener });
      return () => {};
    },
  };
  const off = attachServiceWatch(ctx, {
    noteServiceEvent: () => {
      throw new Error('炸了');
    },
    reconcile: () => {},
  }, { warn: (message) => warns.push(message) });

  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, 'internal/service');
  assert.doesNotThrow(() => listeners[0].listener('schedule', {}));
  assert.equal(warns.length, 1);
  assert.match(warns[0], /炸了/);
  off();
});

test('dispose：退订、注销规则、停 watchdog，不留尾巴', () => {
  const schedule = fakeSchedule();
  const events = fakeEvents();
  const { driver, clock } = makeDriver({ events, schedule });
  driver.start();
  assert.equal(driver.mode(), 'tick');
  assert.equal(clock.intervalCount(), 1);

  driver.dispose();
  assert.equal(driver.mode(), 'interval');
  assert.equal(events.count(), 0);
  assert.deepEqual(schedule.calls.unregister, ['email.poll']);
  assert.equal(clock.intervalCount(), 0);

  driver.reconcile();
  assert.equal(driver.mode(), 'interval', '收摊后 reconcile 不许再切回去');
});
