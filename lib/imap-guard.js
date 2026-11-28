/**
 * dsh-email —— IMAP 守卫层
 *
 * 为什么要有这一层（2026-11-19 05:03 事故）：
 *
 *   imapflow 的 socket 超时处理在 imap-flow.js:1446-1470。socket 静默到 socketTimeout
 *   时它会 new Error('Socket timeout')（:1449，code=ETIMEOUT），然后在 :1466-1469 走
 *   `this.emitError(err)`；emitError 在 closeAfter() 之后执行 `this.emit('error', err)`
 *   （:664）。ImapFlow 是 EventEmitter，没有 'error' 监听器时 emit('error') 是**同步
 *   throw**，而且这个 throw 发生在 socket 的 'timeout' 事件回调里，外面没有任何
 *   try/catch 能接住 —— 于是直接成 uncaughtException，进程 status=1 被 systemd 拉起。
 *
 *   原来的 lib/mail.js 四处使用点（syncFolder / fetchAttachment / sentExists /
 *   appendSent）都只 await 了 connect / fetchOne，从未挂 'error' 监听；fetchOne 那层
 *   try/catch 也救不了：它接的是 promise reject，接不到 EventEmitter 的同步 throw。
 *
 * 这一层只做四件事，不碰 imapflow 源码：
 *
 *   1. 每个 client 一造出来就挂 'error' 与 'close' 监听（实现在 lib/net-guard.js，
 *      SMTP 侧共用），同一个连接的重复 error 只播报一次（后面的降级到 debug）；
 *   2. 受控重连：固定指数退避（base、2×base、4×base，封顶 maxDelayMs），
 *      **连续失败最多 maxRetries 次就停**，不无限重试；成功一次计数归零；
 *   3. 所有 IMAP 动作（connect / getMailboxLock / search / fetchOne / append /
 *      logout）都经 safe() / 内部 try-catch，失败只记日志并返回 {ok:false, error}，
 *      **绝不把异常抛到调用方的事件循环**；
 *   4. factory 从外面注入，测试里能塞假 client，不必连真服务器。
 *
 * 退避、上限、日志去重都来自 lib/net-guard.js；本文件只剩 IMAP 自己的生命周期
 * （连上以后的 error 要丢连接并排重连、mailbox lock 的用法）。
 */
import {
  DEFAULT_RETRY,
  attachClosingErrorSink,
  attachErrorListeners,
  backoffMs,
  codeOf,
  messageOf,
  realTimers,
  resolveRetry,
} from './net-guard.js';

/* ────────────────────────────── 策略常量 ────────────────────────────── */

export { DEFAULT_RETRY, backoffMs, resolveRetry };

/**
 * 连接失败的补充原因：把 imapflow 压在错误对象上的上下文摊平成一行。
 *
 * 只有 message 时，认证失败看起来就是一句 "Command failed"（以及 close 之后的
 * "Connection not available"），日志里认不出是 IMAP 认证/连接问题。
 */
function failureDetail(error) {
  const hints = [];
  if (error?.authenticationFailed) hints.push('认证失败');
  if (error?.serverResponseCode) hints.push(`serverCode=${error.serverResponseCode}`);
  if (error?.rejectedFrom) hints.push(`rejectedFrom=${error.rejectedFrom}`);
  if (error?.command) hints.push(`command=${error.command}`);
  if (error?.cause) hints.push(`cause=${messageOf(error.cause)}`);
  return hints.length ? `（${hints.join('，')}）` : '';
}

/* ────────────────────────────── 监听器 ────────────────────────────── */

/**
 * 给一个 imapflow client 挂 'error' / 'close' 监听。实现在 net-guard，这里保留
 * IMAP 专用的导出名，调用方和测试不用改。
 *
 * @param {import('node:events').EventEmitter} client
 * @param {{
 *   logger?: { info?: Function, warn?: Function, debug?: Function },
 *   label?: string,
 *   onError?: (error: unknown, state: { errors: number }) => void,
 *   onClose?: (state: { errors: number }) => void,
 * }} [options]
 * @returns {{ state: { errors: number, closed: boolean, lastError: unknown }, detach: () => void }}
 */
export function attachImapListeners(client, options = {}) {
  return attachErrorListeners(client, { label: 'imap', ...options });
}

/* ────────────────────────────── 守卫 ────────────────────────────── */

/**
 * 建一个 IMAP 会话守卫。一个业务动作（同步一个文件夹、取一个附件……）配一个守卫，
 * 用完 dispose()。
 *
 * @param {{
 *   factory: () => object,
 *   logger?: { info?: Function, warn?: Function, debug?: Function },
 *   label?: string,
 *   retry?: { maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number },
 *   timers?: { setTimeout: Function, clearTimeout: Function },
 *   sleep?: (ms: number) => Promise<void>,
 * }} options
 */
export function createImapGuard(options = {}) {
  const factory = options.factory;
  if (typeof factory !== 'function') {
    throw new TypeError('createImapGuard 需要 factory()：IMAP client 从外面注入，守卫层不直接依赖 imapflow');
  }
  const logger = options.logger;
  const label = options.label ?? 'imap';
  const retry = resolveRetry(options.retry);
  const timers = options.timers ?? realTimers;
  const sleep =
    options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  let client;
  let listeners;
  let retries = 0; // 连续失败次数，成功一次归零
  let timer;
  let disposed = false;
  let state = 'idle';
  const stats = { connects: 0, failures: 0, reconnects: 0, errorEvents: 0 };

  /*
   * 丢弃连接时，守卫自己的监听摘掉之后旧 client 仍可能 emit('error')（11-28 05:09
   * 事故）：close() 会把挂着的命令用 NoConnection 拒掉（imap-flow.js:2683），
   * beginSession 的 catch 发现 initialReject 已被 close 置空，就走
   * onUnhandledError → emitError → emit('error')（imap-flow.js:2020、664）。
   * 没有监听时 emit 是同步 throw，落在 .catch 回调里就成了 unhandledRejection。
   * 兜底监听在 net-guard 的 attachClosingErrorSink，SMTP 侧共用。
   */
  function dropClient() {
    const old = client;
    client = undefined;
    try {
      listeners?.detach();
    } catch {
      /* 监听摘不掉不影响后面重建 */
    }
    listeners = undefined;
    if (!old) return;
    // 摘掉自己的监听之后、旧 client 彻底结束之前，imapflow 仍可能 emit('error')：
    // 兜底监听必须留到它自己安静下来，不能在 close() 返回时就摘。
    attachClosingErrorSink(old, { logger, label });
    try {
      const closing = old.close?.();
      // 当前 imapflow 的 close() 是同步的，但别赌它永远是：返回 rejected promise 时
      // 没人 await 也算一次逃逸。
      if (closing && typeof closing.then === 'function') {
        closing.catch((error) => {
          logger?.debug?.(`dsh-email: ${label} 关闭旧连接时出错：${messageOf(error)}`);
        });
      }
    } catch (error) {
      logger?.debug?.(`dsh-email: ${label} 关闭旧连接时出错：${messageOf(error)}`);
    }
  }

  function cancelScheduled() {
    if (timer === undefined) return;
    try {
      timers.clearTimeout(timer);
    } catch {
      /* 句柄已经没了 */
    }
    timer = undefined;
  }

  /** 懒建 client，并在**造出来的那一刻**挂好 error/close 监听。 */
  function ensureClient() {
    if (client) return client;
    client = factory();
    listeners = attachImapListeners(client, {
      logger,
      label,
      onError: (error) => {
        stats.errorEvents += 1;
        state = 'failed';
        // error 之后 imapflow 已经 closeAfter() 了，这条连接没救：丢掉，排下一轮重连。
        dropClient();
        scheduleReconnect(error);
      },
    });
    return client;
  }

  async function connectOnce() {
    let one;
    try {
      one = ensureClient();
    } catch (error) {
      // factory 自己抛（配置错了、依赖没装）也按一次失败算，不往外冒
      state = 'failed';
      stats.failures += 1;
      logger?.warn?.(`dsh-email: ${label} 创建 client 失败（${codeOf(error)}）：${messageOf(error)}`);
      return { ok: false, error };
    }
    state = 'connecting';
    try {
      await one.connect();
      if (client !== one) {
        // connect 的 await 期间 error 事件已经把这条连接丢掉了：别把死连接交上去，
        // 按一次失败处理，让 connect() 的退避循环换一条新连接。
        state = 'failed';
        stats.failures += 1;
        logger?.warn?.(`dsh-email: ${label} 刚连上就被 error 事件丢弃，换新连接重试`);
        return { ok: false, error: new Error(`${label} 连接在建立过程中被丢弃`) };
      }
      state = 'ready';
      stats.connects += 1;
      if (retries > 0) {
        logger?.info?.(`dsh-email: ${label} 重连成功（此前连续失败 ${retries} 次）`);
      }
      retries = 0;
      return { ok: true };
    } catch (error) {
      state = 'failed';
      stats.failures += 1;
      logger?.warn?.(
        `dsh-email: ${label} 连接失败（${codeOf(error)}）：${messageOf(error)}${failureDetail(error)}`,
      );
      // 清理本身再出错也只是日志问题，绝不能盖掉上面那条连接失败的 warn，
      // 更不能从 connectOnce 里冒出去——加载期冒出去就是宿主 fatal。
      try {
        dropClient();
      } catch (dropError) {
        logger?.warn?.(
          `dsh-email: ${label} 丢弃旧连接时出错（${codeOf(dropError)}）：${messageOf(dropError)}`,
        );
      }
      return { ok: false, error };
    }
  }

  /**
   * 带退避的连接：首发 + 最多 maxRetries 次重试，全失败就返回 {ok:false}。
   * 永远不抛。
   */
  async function connect() {
    if (disposed) return { ok: false, error: new Error(`${label} 守卫已 dispose`) };
    // 已经有排着的重连就取消，由当前这轮接管计数，别两路同时连
    cancelScheduled();
    const total = 1 + retry.maxRetries;
    let lastError;
    for (let attempt = 1; attempt <= total; attempt += 1) {
      const result = await connectOnce();
      if (result.ok) return result;
      lastError = result.error;
      retries += 1;
      if (attempt >= total) break;
      const delay = backoffMs(attempt, retry);
      logger?.warn?.(
        `dsh-email: ${label} ${delay}ms 后重连（第 ${attempt}/${retry.maxRetries} 次）`,
      );
      await sleep(delay);
      if (disposed) return { ok: false, error: lastError };
    }
    logger?.warn?.(
      `dsh-email: ${label} 连续失败 ${total} 次已到上限，这一轮放弃，等下一拍再试（code=${codeOf(lastError)}）`,
    );
    return { ok: false, error: lastError };
  }

  /**
   * error 事件之后的重连调度：退避定时器 + 次数上限。
   * 到顶就只 warn 一次并停下，绝不无限刷连接。
   */
  function scheduleReconnect(error) {
    if (disposed) return;
    if (timer !== undefined) return; // 已经排了一个，别叠
    if (retries >= retry.maxRetries) {
      logger?.warn?.(
        `dsh-email: ${label} 重连次数已到上限（${retry.maxRetries} 次，最后一次 ${codeOf(error)}），不再重连，等下一拍轮询重建`,
      );
      return;
    }
    retries += 1;
    stats.reconnects += 1;
    const delay = backoffMs(retries, retry);
    logger?.info?.(
      `dsh-email: ${label} 安排重连（第 ${retries}/${retry.maxRetries} 次，${delay}ms 后）`,
    );
    timer = timers.setTimeout(() => {
      timer = undefined;
      if (disposed) return undefined;
      // 返回 promise：真实 setTimeout 会忽略，测试里可以 await 到重连结束
      return reconnect();
    }, delay);
  }

  async function reconnect() {
    if (disposed) return;
    const result = await connectOnce();
    if (result.ok) return;
    // connectOnce 成功会重置 retries；失败时这里继续排，直到到顶
    scheduleReconnect(result.error);
  }

  /** 包一层：动作失败只返 {ok:false, error}，绝不抛。 */
  async function safe(name, fn) {
    try {
      return { ok: true, value: await fn() };
    } catch (error) {
      stats.failures += 1;
      logger?.warn?.(
        `dsh-email: ${label} ${name} 失败（${codeOf(error)}）：${messageOf(error)}`,
      );
      return { ok: false, error };
    }
  }

  /**
   * 连接 + 跑一段业务 + 统一收尾。业务体和收尾都在 try/catch 里，
   * 任何异常到这里为止。release/logout 由调用方在 work 的 finally 里做，
   * 因为 mailbox lock 的作用域在业务里。
   */
  async function withClient(name, work) {
    if (disposed) return { ok: false, error: new Error(`${label} 守卫已 dispose`), stage: 'disposed' };
    const connected = await connect();
    if (!connected.ok) return { ok: false, error: connected.error, stage: 'connect' };
    const one = client;
    if (!one) return { ok: false, error: new Error(`${label} 连接没建起来`), stage: 'connect' };
    try {
      return { ok: true, value: await work(one) };
    } catch (error) {
      stats.failures += 1;
      logger?.warn?.(`dsh-email: ${label} ${name} 失败（${codeOf(error)}）：${messageOf(error)}`);
      return { ok: false, error, stage: name };
    }
  }

  /** 收尾 logout：失败只记 debug，不抛、不拖累业务结果。 */
  async function logout() {
    const one = client;
    if (!one) return;
    try {
      await one.logout();
    } catch (error) {
      logger?.debug?.(`dsh-email: ${label} logout 失败（可忽略）：${messageOf(error)}`);
    }
    dropClient();
  }

  return {
    connect,
    connectOnce,
    safe,
    withClient,
    logout,
    client: () => client,
    state: () => state,
    retries: () => retries,
    stats: () => ({ ...stats, retries, state }),
    /** 测试用：把排着的重连定时器立刻敲掉。 */
    pendingReconnect: () => timer !== undefined,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelScheduled();
      dropClient();
      state = 'closed';
    },
  };
}
