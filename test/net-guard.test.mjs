/**
 * 公共守卫层（lib/net-guard.js）的单测。
 *
 * 证明：退避封顶、监听器戴上/摘下的差别、重复 error 只播报一次、
 * withRetry 的次数上限与「不可重试错误当场返回」，全程不联网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_RETRY,
  attachErrorListeners,
  backoffMs,
  resolveRetry,
  withRetry,
} from '../lib/net-guard.js';

function fakeLogger() {
  const lines = [];
  const record = (level) => (message) => lines.push({ level, message: String(message) });
  return {
    lines,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    count(level, needle) {
      return lines.filter(
        (one) => one.level === level && (needle === undefined || one.message.includes(needle)),
      ).length;
    },
  };
}

function timeoutError(command = 'CONN') {
  const error = new Error('Socket timeout');
  error.code = 'ETIMEDOUT';
  error.command = command;
  return error;
}

test('backoffMs / resolveRetry：指数退避封顶，非法输入收敛', () => {
  assert.equal(backoffMs(1, DEFAULT_RETRY), 1000);
  assert.equal(backoffMs(3, DEFAULT_RETRY), 4000);
  assert.equal(backoffMs(9, DEFAULT_RETRY), 8000, '封顶，不许指数爆表');
  assert.deepEqual(resolveRetry({ maxRetries: -2, baseDelayMs: 0, maxDelayMs: 0 }), {
    maxRetries: 0,
    baseDelayMs: 1000,
    maxDelayMs: 8000,
  });
});

test('对照：裸 EventEmitter 收到 error 同步抛，戴上守卫不抛且首错只 warn 一次', () => {
  const bare = new EventEmitter();
  assert.throws(() => bare.emit('error', timeoutError()), /Socket timeout/);

  const logger = fakeLogger();
  const emitter = new EventEmitter();
  const watch = attachErrorListeners(emitter, { logger, label: 'net test' });

  assert.doesNotThrow(() => emitter.emit('error', timeoutError()));
  assert.doesNotThrow(() => emitter.emit('error', timeoutError()));
  assert.equal(logger.count('warn'), 1, '同一连接的重复 error 只留一条 warn');
  assert.equal(logger.count('debug', '累计 2 次'), 1, '后续 error 降级到 debug');
  assert.equal(watch.state.errors, 2);

  watch.detach();
  assert.throws(() => emitter.emit('error', timeoutError()), /Socket timeout/, '摘了监听就又回到裸奔状态');
});

test('监听器回调自己抛错也只 warn，不往外冒', () => {
  const logger = fakeLogger();
  const emitter = new EventEmitter();
  attachErrorListeners(emitter, {
    logger,
    label: 'net test',
    onError: () => {
      throw new Error('回调炸了');
    },
    onClose: () => {
      throw new Error('close 回调炸了');
    },
  });
  assert.doesNotThrow(() => emitter.emit('error', timeoutError()));
  assert.doesNotThrow(() => emitter.emit('close'));
  assert.equal(logger.count('warn', 'error 回调处理失败'), 1);
  assert.equal(logger.count('warn', 'close 回调处理失败'), 1);
});

test('日志器自己抛错也不能从事件回调里冒出去', () => {
  const emitter = new EventEmitter();
  attachErrorListeners(emitter, {
    logger: {
      warn() {
        throw new Error('logger 炸了');
      },
      debug() {
        throw new Error('logger debug 炸了');
      },
    },
    label: 'net test',
  });
  assert.doesNotThrow(() => emitter.emit('error', timeoutError()));
  assert.doesNotThrow(() => emitter.emit('error', timeoutError()));
  assert.doesNotThrow(() => emitter.emit('close'));
});

test('withRetry：首发 + 2 次重试，退避 10/20ms，到顶返回 ok:false 不抛', async () => {
  const logger = fakeLogger();
  const waited = [];
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      throw timeoutError();
    },
    {
      label: 'net test',
      logger,
      retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 40 },
      sleep: async (ms) => waited.push(ms),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.equal(result.attempts, 3);
  assert.equal(calls, 3, '一次都不许多试');
  assert.deepEqual(waited, [10, 20]);
  assert.equal(logger.count('warn', '已到上限'), 1);
});

test('withRetry：shouldRetry=false 当场返回，不做无意义重试', async () => {
  const logger = fakeLogger();
  let calls = 0;
  const authError = new Error('Invalid login');
  authError.code = 'EAUTH';
  const result = await withRetry(
    async () => {
      calls += 1;
      throw authError;
    },
    {
      label: 'net test',
      logger,
      retry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 1 },
      sleep: async () => {},
      shouldRetry: () => false,
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 1);
  assert.equal(result.retryable, false);
  assert.equal(calls, 1);
  assert.equal(logger.count('warn', '不重试'), 1);
  assert.equal(logger.count('warn', '已到上限'), 0, '主动放弃的失败不再报「到上限」');
});

test('withRetry：最后一次尝试成功就返回 ok:true，attempts 记实际次数', async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls < 2) throw timeoutError();
      return 'done';
    },
    {
      retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1 },
      sleep: async () => {},
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.value, 'done');
  assert.equal(result.attempts, 2);
});
