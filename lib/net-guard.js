/**
 * dsh-email —— 网络守卫公共层（IMAP / SMTP 共用）
 *
 * 为什么抽这一层：11-19 05:03 的 IMAP 事故（socket 超时 → emit('error') → 没有
 * 监听器 → 同步 throw → uncaughtException → systemd 拉起）不是 IMAP 独有的。
 * nodemailer 的 transporter 同样是 EventEmitter：连接池里的空闲连接超时/被服务器
 * 断开时，pool-resource.js:100/149/209/225 会 `this.emit('error', err)`，mailer
 * 的转发（mailer/index.js:74-84）再在 transporter 上 emit('error') —— 没有监听器
 * 就是同一个死法。所以把「挂监听、退避、日志去重、次数上限」抽到这里，两侧共用。
 *
 * 这里只放**不依赖具体协议**的东西：
 *
 *   · DEFAULT_RETRY / backoffMs / resolveRetry：指数退避 + 封顶；
 *   · attachErrorListeners：给任意 EventEmitter 挂 error/close，首错 warn、
 *     后续 debug，回调自己抛错也不外冒；
 *   · withRetry：一次动作最多 1 + maxRetries 次，到顶返回 {ok:false}，永不抛；
 *   · realTimers / messageOf / codeOf：小工具，定时器 unref 不钉住进程。
 *
 * 明确不做：不注册 process.on('uncaughtException')。宿主兜底不归插件抢。
 */

/* ────────────────────────────── 策略常量 ────────────────────────────── */

/**
 * 默认重连策略。maxRetries 是**重试次数**，不含首次；一次动作最多 1 + maxRetries 次。
 */
export const DEFAULT_RETRY = Object.freeze({
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 8000,
});

/** 真时钟。守卫的退避定时器要 unref，别因为等重试把进程钉住。 */
export const realTimers = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    if (typeof handle?.unref === 'function') handle.unref();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle);
  },
};

/* ────────────────────────────── 小工具 ────────────────────────────── */

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

export function codeOf(error) {
  const code = error?.code;
  return typeof code === 'string' && code ? code : 'ERR';
}

/** 第 attempt 次重试前等多久：base、2×base、4×base……封顶 maxDelayMs。 */
export function backoffMs(attempt, retry = DEFAULT_RETRY) {
  const n = Math.max(1, Math.trunc(Number(attempt) || 1));
  return Math.min(retry.baseDelayMs * 2 ** (n - 1), retry.maxDelayMs);
}

export function resolveRetry(retry) {
  const merged = { ...DEFAULT_RETRY, ...(retry ?? {}) };
  return {
    maxRetries: Math.max(0, Math.trunc(Number(merged.maxRetries) || 0)),
    baseDelayMs: Math.max(1, Math.trunc(Number(merged.baseDelayMs) || DEFAULT_RETRY.baseDelayMs)),
    maxDelayMs: Math.max(1, Math.trunc(Number(merged.maxDelayMs) || DEFAULT_RETRY.maxDelayMs)),
  };
}

/** 默认可注入的 sleep：真定时器也 unref，测试里换成同步推进的假实现。 */
export function defaultSleep(ms) {
  return new Promise((resolve) => {
    const handle = realTimers.setTimeout(resolve, ms);
    // 极少数环境（假定时器）不返回句柄，resolve 仍然有效
    void handle;
  });
}

/* ────────────────────────────── 监听器 ────────────────────────────── */

/**
 * 给一个 EventEmitter（imapflow client / nodemailer transporter）挂 'error' 与
 * 'close'。**这是防 uncaught 的关键一步**：只要存在 'error' 监听器，
 * `emit('error', err)` 就变成一次普通回调，而不是同步 throw。
 *
 * @param {import('node:events').EventEmitter} emitter
 * @param {{
 *   logger?: { info?: Function, warn?: Function, debug?: Function },
 *   label?: string,
 *   onError?: (error: unknown, state: { errors: number }) => void,
 *   onClose?: (state: { errors: number }) => void,
 * }} [options]
 * @returns {{ state: { errors: number, closed: boolean, lastError: unknown }, detach: () => void }}
 */
export function attachErrorListeners(emitter, options = {}) {
  if (!emitter || typeof emitter.on !== 'function') {
    throw new TypeError('attachErrorListeners 需要 EventEmitter');
  }
  const { logger, label = 'net' } = options;
  const state = { errors: 0, closed: false, lastError: undefined };

  const onError = (error) => {
    state.errors += 1;
    state.lastError = error;
    // 日志器自己抛错也不能从事件回调里冒出去（这个位置没人接）
    try {
      if (state.errors === 1) {
        // 首次：warn，带上底层 code（ETIMEOUT / ECONNRESET / ESOCKET…），一眼能对日志
        logger?.warn?.(
          `dsh-email: ${label} 连接出错（${codeOf(error)}）：${messageOf(error)}；已由守卫接住，不再冒到顶层`,
        );
      } else {
        // 同一连接后续的 error（重连失败、close 过程中的连锁）只留痕，不刷屏
        logger?.debug?.(
          `dsh-email: ${label} 连接再次出错（${codeOf(error)}）：${messageOf(error)}，本连接累计 ${state.errors} 次`,
        );
      }
    } catch {
      /* 忽略日志器自身的错误 */
    }
    try {
      options.onError?.(error, state);
    } catch (error2) {
      // 回调自己出错也不能往外冒：这条路本身就是防 uncaught 的
      logger?.warn?.(`dsh-email: ${label} error 回调处理失败：${messageOf(error2)}`);
    }
  };

  const onClose = () => {
    state.closed = true;
    try {
      logger?.debug?.(`dsh-email: ${label} 连接已关闭（本连接累计 error ${state.errors} 次）`);
    } catch {
      /* 忽略日志器自身的错误 */
    }
    try {
      options.onClose?.(state);
    } catch (error) {
      logger?.warn?.(`dsh-email: ${label} close 回调处理失败：${messageOf(error)}`);
    }
  };

  emitter.on('error', onError);
  emitter.on('close', onClose);

  return {
    state,
    detach() {
      emitter.removeListener?.('error', onError);
      emitter.removeListener?.('close', onClose);
    },
  };
}

/* ────────────────────────────── 有界重试 ────────────────────────────── */

/**
 * 跑一次动作，失败按退避重试，**最多 1 + retry.maxRetries 次**。永不抛。
 *
 * shouldRetry 返回 false 的错误（鉴权失败、收件人被拒…）当场返回，不做无意义重试；
 * 发信这种有副作用的动作还能靠它避免「其实已经发出去了还重发一份」。
 *
 * @param {(attempt: number) => Promise<any>} attemptFn
 * @param {{
 *   label?: string,
 *   logger?: object,
 *   retry?: object,
 *   sleep?: (ms: number) => Promise<void>,
 *   shouldRetry?: (error: unknown) => boolean,
 *   onRetry?: (attempt: number, error: unknown, delay: number) => void,
 * }} [options]
 */
export async function withRetry(attemptFn, options = {}) {
  const label = options.label ?? 'net';
  const logger = options.logger;
  const retry = resolveRetry(options.retry);
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry = options.shouldRetry ?? (() => true);
  const total = 1 + retry.maxRetries;

  let attempt = 0;
  let lastError;
  while (attempt < total) {
    attempt += 1;
    try {
      return { ok: true, value: await attemptFn(attempt), attempts: attempt };
    } catch (error) {
      lastError = error;
      if (!shouldRetry(error)) {
        logger?.warn?.(
          `dsh-email: ${label} 第 ${attempt} 次失败（${codeOf(error)}）：${messageOf(error)}，这类错误不重试`,
        );
        return { ok: false, error, attempts: attempt, retryable: false };
      }
      if (attempt >= total) break;
      const delay = backoffMs(attempt, retry);
      logger?.warn?.(
        `dsh-email: ${label} 第 ${attempt}/${retry.maxRetries} 次失败（${codeOf(error)}）：${messageOf(error)}，${delay}ms 后重试`,
      );
      try {
        options.onRetry?.(attempt, error, delay);
      } catch (error2) {
        logger?.warn?.(`dsh-email: ${label} 重试回调处理失败：${messageOf(error2)}`);
      }
      await sleep(delay);
    }
  }
  logger?.warn?.(
    `dsh-email: ${label} 连续失败 ${attempt} 次已到上限，这一轮放弃（code=${codeOf(lastError)}）`,
  );
  return { ok: false, error: lastError, attempts: attempt, retryable: true };
}

/* ────────────────────────────── 丢弃连接时的兜底 ────────────────────────────── */

/**
 * 丢弃连接（imap client / smtp transporter）时，给旧实例留一个兜底 'error' 监听。
 *
 * 为什么不能摘干净就走（2026-11-28 05:09 事故）：调用方先 detach 自己的监听、再
 * close()；而 close() 会把还挂着的请求/命令用 NoConnection 之类的次生错误拒掉，
 * 库随后 emit('error') 报那次失败。没有监听器时 EventEmitter 的 emit 是**同步
 * throw**，这个 throw 落在 promise 的 .catch 回调里就变成没人接的 rejected
 * promise → unhandledRejection → 宿主当致命错误退出。
 *
 * 兜底监听只记一次 debug：首次错误已经由 detach 前的守卫监听负责播报，这里只是
 * 接住 close 之后的次生噪音，不刷屏、也不丢痕迹。
 *
 * 监听故意不摘：次生错误发生在 close() 之后的微任务里，close() 一返回就摘等于没挂。
 *
 * @param {import('node:events').EventEmitter} emitter
 * @param {{ logger?: { debug?: Function }, label?: string }} [options]
 * @returns {((error: unknown) => void) | undefined}
 */
export function attachClosingErrorSink(emitter, options = {}) {
  const { logger, label = 'net' } = options;
  if (!emitter || typeof emitter.on !== 'function') return undefined;
  let reported = false;
  const sink = (error) => {
    if (reported) return;
    reported = true;
    try {
      logger?.debug?.(
        `dsh-email: ${label} 连接已丢弃，忽略尾随的 error（${codeOf(error)}）：${messageOf(error)}`,
      );
    } catch {
      /* 日志器自己抛错也不能从事件回调里冒出去 */
    }
  };
  try {
    emitter.on('error', sink);
  } catch {
    /* 挂不上只能靠调用方的 try/catch */
  }
  return sink;
}
