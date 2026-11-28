/**
 * dsh-email —— SMTP 守卫层（nodemailer）
 *
 * 为什么要有这一层：
 *
 *   nodemailer 的 transporter 也是 EventEmitter。连接池里的连接超时或被服务器断开时，
 *   smtp-pool/pool-resource.js:99-106/147-151/207-211/219-226 会 `this.emit('error', err)`；
 *   mailer/index.js:74-84 把它转发成 transporter 上的 emit('error')。只要有一个监听器
 *   就够了，没有的话和 IMAP 那次事故一模一样：**同步 throw，外面接不住，进程被拉起**。
 *   原来的 makeTransport() 从没挂过监听，sendMail() 也没兜错：sendMail 一 reject，
 *   调用方（email_send 工具 / 定时那一拍）就吃一个未处理拒绝。
 *
 * 这一层的四件事：
 *
 *   1. transporter 一造出来就挂 'error'/'close' 监听（共用 lib/net-guard.js）：
 *      首错 warn、同一条连接后续只 debug，回调自己出错也不外冒；
 *   2. send / verify 都包成有界重试：默认首发 + 2 次重试（共 3 次，间隔 1s/2s，
 *      封顶 4s）。**只重试「信还没发出去」的错误**：连接/握手阶段
 *      （err.command === 'CONN' / 'EHLO' 或连接类 errno）。已经进了 MAIL/RCPT/DATA
 *      阶段的失败不重试，避免服务器其实已收下、这边又发一份；
 *   3. 任何失败只返回 `{ok:false, error, code, attempts, stage}`，绝不抛；
 *   4. factory 从外面注入，单测能塞假 transporter，不联网、不发信。
 *
 * 明确不做：不注册 process.on('uncaughtException')，不在后台无限重连。
 * 连接池上限写在 lib/mail.js 的 makeTransport()（maxConnections/maxMessages），
 * 守卫只负责「一次发信动作最多试几次」。
 */
import {
  attachClosingErrorSink,
  attachErrorListeners,
  codeOf,
  messageOf,
  realTimers,
  resolveRetry,
  withRetry,
} from './net-guard.js';

/* ────────────────────────────── 策略常量 ────────────────────────────── */

/**
 * SMTP 默认重试：首发 + 2 次 = 最多 3 次，1s / 2s 退避，封顶 4s。
 * 比 IMAP 少一次：发信有副作用，宁可快点把失败交回去，也不长时间挂着。
 */
export const DEFAULT_SMTP_RETRY = Object.freeze({
  maxRetries: 2,
  baseDelayMs: 1000,
  maxDelayMs: 4000,
});

/** 连接/握手阶段的错误：这时候信一定还没交出去，重试安全。 */
const SAFE_RETRY_CODES = new Set([
  'ETIMEDOUT',
  'ETIMEOUT',
  'ECONNECTION',
  'ECONNRESET',
  'ESOCKET',
  'EPIPE',
  'EDNS',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const SAFE_RETRY_COMMANDS = new Set(['CONN', 'EHLO']);

/**
 * 这个错误重试安全吗？
 *
 * 安全 = 错误发生在连接/握手阶段（command 是 CONN/EHLO，或没有 command 但 errno 是
 * 连接类）。一旦到了 MAIL/RCPT/DATA 阶段，服务器可能已经收下，重试就有重复发信风险，
 * 一律不重试，直接返回失败让调用方决定。
 */
export function isRetryable(error) {
  if (!error) return false;
  const command = String(error.command ?? '').toUpperCase();
  // 鉴权失败、信封被拒：重试多少次都是同一个结果
  if (command === 'AUTH' || command === 'MAIL' || command === 'RCPT' || command === 'DATA') {
    return false;
  }
  if (SAFE_RETRY_COMMANDS.has(command)) return true;
  const code = String(error.code ?? '').toUpperCase();
  if (SAFE_RETRY_CODES.has(code)) return command === '';
  // 4xx 是服务器临时拒绝（灰名单、限流）；5xx 是永久拒绝
  const responseCode = Number(error.responseCode);
  if (Number.isFinite(responseCode) && responseCode >= 400 && responseCode < 500) {
    return command === 'CONN' || command === '';
  }
  return false;
}

/* ────────────────────────────── 守卫 ────────────────────────────── */

/**
 * @param {{
 *   factory: () => object,
 *   logger?: { info?: Function, warn?: Function, debug?: Function },
 *   label?: string,
 *   retry?: { maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number },
 *   timers?: { setTimeout: Function, clearTimeout: Function },
 *   sleep?: (ms: number) => Promise<void>,
 * }} options
 */
export function createSmtpGuard(options = {}) {
  const factory = options.factory;
  if (typeof factory !== 'function') {
    throw new TypeError('createSmtpGuard 需要 factory()：transporter 从外面注入，守卫层不直接依赖 nodemailer');
  }
  const logger = options.logger;
  const label = options.label ?? 'SMTP';
  const retry = resolveRetry(options.retry ?? DEFAULT_SMTP_RETRY);
  const timers = options.timers ?? realTimers;
  const sleep =
    options.sleep ??
    ((ms) =>
      new Promise((resolve) => {
        // 用注入的 timers，测试里能同步推进；真定时器 unref，不钉住进程
        timers.setTimeout(resolve, ms);
      }));

  let transport;
  let listeners;
  let disposed = false;
  let state = 'idle';
  const stats = { sends: 0, verifies: 0, failures: 0, retries: 0, errorEvents: 0, closes: 0 };

  function dropTransport() {
    const old = transport;
    transport = undefined;
    try {
      listeners?.detach();
    } catch {
      /* 监听摘不掉不影响收尾 */
    }
    listeners = undefined;
    if (!old) return;
    // 和 IMAP 侧同一个坑（11-28 05:09 事故的 SMTP 版）：摘掉自己的监听后，
    // transporter 关闭时连接池仍可能 emit('error')；没有监听就是同步 throw，
    // 落在 promise 的 .catch 里就成 unhandledRejection。兜底监听留给旧实例。
    attachClosingErrorSink(old, { logger, label });
    try {
      const closing = old.close?.();
      stats.closes += 1;
      // 当前 nodemailer 的 close() 是同步的，但别赌它永远是：返回 rejected promise
      // 时没人 await 也算一次逃逸。
      if (closing && typeof closing.then === 'function') {
        closing.catch((error) => {
          logger?.debug?.(`dsh-email: ${label} 关闭 transporter 时出错：${messageOf(error)}`);
        });
      }
    } catch (error) {
      logger?.debug?.(`dsh-email: ${label} 关闭 transporter 时出错：${messageOf(error)}`);
    }
  }

  /** 懒建 transporter，并在**造出来的那一刻**挂好监听。 */
  function ensureTransport() {
    if (transport) return transport;
    const one = factory();
    if (!one || typeof one.sendMail !== 'function') {
      throw new TypeError(`${label} factory 没返回带 sendMail() 的 transporter`);
    }
    transport = one;
    listeners = attachErrorListeners(one, {
      logger,
      label: `${label} transporter`,
      onError: () => {
        stats.errorEvents += 1;
        state = 'failed';
      },
      onClose: () => {
        state = 'closed';
      },
    });
    return one;
  }

  /**
   * 发一封。成功 `{ok:true, value: info, attempts}`；
   * 失败 `{ok:false, error, code, attempts, stage, retryable}`。永不抛。
   */
  async function send(mail) {
    if (disposed) {
      return { ok: false, error: new Error(`${label} 守卫已 dispose`), code: 'ERR', attempts: 0, stage: 'disposed' };
    }
    let one;
    try {
      one = ensureTransport();
    } catch (error) {
      stats.failures += 1;
      state = 'failed';
      logger?.warn?.(`dsh-email: ${label} 创建 transporter 失败（${codeOf(error)}）：${messageOf(error)}`);
      return { ok: false, error, code: codeOf(error), attempts: 0, stage: 'create' };
    }
    state = 'sending';
    const result = await withRetry(
      async () => {
        stats.sends += 1;
        return one.sendMail(mail);
      },
      {
        label: `${label} sendMail`,
        logger,
        retry,
        sleep,
        shouldRetry: isRetryable,
        onRetry: () => {
          stats.retries += 1;
          state = 'failed';
        },
      },
    );
    if (result.ok) {
      state = 'ready';
      return result;
    }
    stats.failures += 1;
    state = 'failed';
    return {
      ok: false,
      error: result.error,
      code: codeOf(result.error),
      attempts: result.attempts,
      stage: 'send',
      retryable: result.retryable,
    };
  }

  /** 验证连接。同样不抛，失败返回 `{ok:false, error}`。 */
  async function verify() {
    if (disposed) {
      return { ok: false, error: new Error(`${label} 守卫已 dispose`), code: 'ERR', stage: 'disposed' };
    }
    let one;
    try {
      one = ensureTransport();
    } catch (error) {
      stats.failures += 1;
      logger?.warn?.(`dsh-email: ${label} 创建 transporter 失败（${codeOf(error)}）：${messageOf(error)}`);
      return { ok: false, error, code: codeOf(error), stage: 'create' };
    }
    if (typeof one.verify !== 'function') {
      return {
        ok: false,
        error: new Error(`${label} transporter 没有 verify()`),
        code: 'ERR',
        stage: 'verify',
      };
    }
    stats.verifies += 1;
    try {
      const value = await one.verify();
      state = 'ready';
      return { ok: true, value, attempts: 1 };
    } catch (error) {
      stats.failures += 1;
      state = 'failed';
      logger?.warn?.(`dsh-email: ${label} verify 失败（${codeOf(error)}）：${messageOf(error)}`);
      return { ok: false, error, code: codeOf(error), attempts: 1, stage: 'verify' };
    }
  }

  return {
    send,
    verify,
    /** 收尾：摘监听 + close transporter。失败只记 debug，不抛。 */
    close() {
      dropTransport();
      if (state !== 'failed') state = 'closed';
    },
    transport: () => transport,
    state: () => state,
    stats: () => ({ ...stats, state }),
    dispose() {
      if (disposed) return;
      disposed = true;
      dropTransport();
      state = 'closed';
    },
  };
}
