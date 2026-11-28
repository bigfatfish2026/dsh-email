/**
 * SMTP 守卫层（lib/smtp-guard.js）单测 + 真 nodemailer 打假 SMTP 服务器。
 *
 * 前半段用假 transporter（EventEmitter），不联网：
 *   · 未挂监听时 emit('error') 会同步抛（事故机制），挂上守卫后不抛；
 *   · 连接阶段 ETIMEDOUT 有界重试后返回 {ok:false}；
 *   · 已经进 DATA 阶段的失败不重试（防重复发信）；
 *   · 鉴权失败不重试；verify 失败返回 ok:false；dispose 摘监听并关 transporter。
 *
 * 后半段用真 nodemailer 连本机 socket 上的假 SMTP 服务器（127.0.0.1，随机端口）：
 *   · 服务器不打招呼 → greeting 超时，sendMail 返回 ok:false，进程不退出；
 *   · 服务器打招呼后立刻断连 → ESOCKET/ECONNECTION，同样返回 ok:false。
 * 全程不发任何真实邮件，也不碰凭据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import nodemailer from 'nodemailer';
import { createSmtpGuard, DEFAULT_SMTP_RETRY, isRetryable } from '../lib/smtp-guard.js';
import { makeTransport } from '../lib/mail.js';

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

function smtpError(message, code, command) {
  const error = new Error(message);
  error.code = code;
  if (command) error.command = command;
  return error;
}

/** 假 transporter：只实现守卫用到的 sendMail / verify / close。 */
class FakeTransporter extends EventEmitter {
  constructor(behaviour = {}) {
    super();
    this.behaviour = behaviour;
    this.calls = { sendMail: 0, verify: 0, close: 0 };
  }

  async sendMail() {
    this.calls.sendMail += 1;
    if (typeof this.behaviour.onSendMail === 'function') {
      return this.behaviour.onSendMail(this, this.calls.sendMail);
    }
    if (this.behaviour.sendError) throw this.behaviour.sendError;
    return { messageId: '<fake@dsh-email>', accepted: ['a@example.com'], response: '250 OK' };
  }

  async verify() {
    this.calls.verify += 1;
    if (this.behaviour.verifyError) throw this.behaviour.verifyError;
    return true;
  }

  close() {
    this.calls.close += 1;
  }
}

const FAST = { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 40 };

function quietSleep() {
  const waited = [];
  return { waited, sleep: async (ms) => waited.push(ms) };
}

/* ────────────────────────────── 1. 事件与失败语义 ────────────────────────────── */

test('对照：裸 transporter emit(error) 同步抛；守卫挂上后不抛，首错一条 warn', async () => {
  const logger = fakeLogger();
  const transport = new FakeTransporter();
  assert.throws(
    () => transport.emit('error', smtpError('socket hang up', 'ESOCKET')),
    /socket hang up/,
    '没有 error 监听时 transporter 的 emit(error) 必须同步抛——这就是会掀宿主的路径',
  );

  const guard = createSmtpGuard({ factory: () => transport, logger, label: 'SMTP test', retry: FAST, sleep: quietSleep().sleep });
  const sent = await guard.send({ to: 'a@example.com', subject: 's', text: 't' });
  assert.equal(sent.ok, true);

  assert.doesNotThrow(() => transport.emit('error', smtpError('idle socket reset', 'ECONNRESET')));
  assert.doesNotThrow(() => transport.emit('error', smtpError('again', 'ECONNRESET')));
  assert.equal(logger.count('warn', 'ECONNRESET'), 1, '同一 transporter 只播报第一条 error');
  assert.equal(guard.stats().errorEvents, 2);
  assert.equal(guard.state(), 'failed');

  guard.dispose();
  assert.equal(transport.calls.close, 1);
  // dispose 摘掉守卫监听之后，旧 transporter 仍可能报尾随 error（连接池收尾）：
  // 兜底监听接住，不抛——见 11-28 05:09 那次 unhandledRejection。
  assert.doesNotThrow(() => transport.emit('error', smtpError('after dispose', 'ESOCKET')));
  assert.equal(logger.count('debug', '尾随的 error'), 1, '兜底监听留一条 debug，别静默吞掉');
});

test('send 连接阶段 ETIMEDOUT：重试 2 次后返回 ok:false，不抛到事件循环', async () => {
  const logger = fakeLogger();
  const { waited, sleep } = quietSleep();
  const transport = new FakeTransporter({ sendError: smtpError('Connection timeout', 'ETIMEDOUT', 'CONN') });
  const guard = createSmtpGuard({
    factory: () => transport,
    logger,
    label: 'SMTP test',
    retry: FAST,
    sleep,
  });

  let escaped;
  let sent;
  try {
    sent = await guard.send({ to: 'a@example.com' });
  } catch (error) {
    escaped = error;
  }

  assert.equal(escaped, undefined, 'send 不许把异常抛给调用方');
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'ETIMEDOUT');
  assert.equal(sent.attempts, 1 + FAST.maxRetries);
  assert.equal(transport.calls.sendMail, 3, '首发 + 2 次重试，就这么多');
  assert.deepEqual(waited, [10, 20], '退避 10 / 20ms');
  assert.equal(logger.count('warn', '已到上限'), 1);
  guard.dispose();
});

test('send 已进 DATA 阶段才失败：不重试，直接返回 ok:false 和 retryable:false', async () => {
  const logger = fakeLogger();
  const transport = new FakeTransporter({ sendError: smtpError('Timeout', 'ETIMEDOUT', 'DATA') });
  const guard = createSmtpGuard({
    factory: () => transport,
    logger,
    label: 'SMTP test',
    retry: FAST,
    sleep: quietSleep().sleep,
  });

  const sent = await guard.send({ to: 'a@example.com' });
  assert.equal(sent.ok, false);
  assert.equal(sent.attempts, 1, '信可能已经交出去了，绝不重发');
  assert.equal(sent.retryable, false);
  assert.equal(transport.calls.sendMail, 1);
  assert.equal(logger.count('warn', '不重试'), 1);
  guard.dispose();
});

test('isRetryable：连接/握手类可重试，鉴权与信封/数据阶段不可重试', () => {
  assert.equal(isRetryable(smtpError('x', 'ETIMEDOUT', 'CONN')), true);
  assert.equal(isRetryable(smtpError('x', 'ECONNECTION', 'EHLO')), true);
  assert.equal(isRetryable(smtpError('x', 'ESOCKET')), true);
  assert.equal(isRetryable(smtpError('x', 'EAUTH', 'AUTH')), false);
  assert.equal(isRetryable(smtpError('x', 'EENVELOPE', 'MAIL')), false);
  assert.equal(isRetryable(smtpError('x', 'ETIMEDOUT', 'DATA')), false);
  assert.equal(isRetryable(smtpError('x', 'EPROTOCOL', 'RCPT')), false);
});

test('鉴权失败不重试：一次就返回 ok:false', async () => {
  const transport = new FakeTransporter({ sendError: smtpError('Invalid login', 'EAUTH', 'AUTH') });
  const guard = createSmtpGuard({ factory: () => transport, logger: fakeLogger(), label: 'SMTP test', retry: FAST, sleep: quietSleep().sleep });
  const sent = await guard.send({ to: 'a@example.com' });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'EAUTH');
  assert.equal(sent.attempts, 1);
  assert.equal(transport.calls.sendMail, 1);
  guard.dispose();
});

test('verify 失败返回 ok:false；成功返回 ok:true', async () => {
  const bad = createSmtpGuard({
    factory: () => new FakeTransporter({ verifyError: smtpError('Greeting never received', 'ETIMEDOUT', 'CONN') }),
    logger: fakeLogger(),
    label: 'SMTP test',
    sleep: quietSleep().sleep,
  });
  assert.equal((await bad.verify()).ok, false);
  bad.dispose();

  const good = createSmtpGuard({
    factory: () => new FakeTransporter(),
    logger: fakeLogger(),
    label: 'SMTP test',
  });
  assert.equal((await good.verify()).ok, true);
  good.dispose();
});

test('factory 抛错 / 返回没 sendMail 的对象：返回 ok:false，不抛', async () => {
  const logger = fakeLogger();
  const broken = createSmtpGuard({
    factory: () => {
      throw new Error('依赖没装');
    },
    logger,
    label: 'SMTP test',
  });
  const sent = await broken.send({ to: 'a@example.com' });
  assert.equal(sent.ok, false);
  assert.equal(sent.stage, 'create');
  assert.match(String(sent.error.message), /依赖没装/);
  broken.dispose();

  const empty = createSmtpGuard({ factory: () => ({}), logger, label: 'SMTP test' });
  const worse = await empty.send({ to: 'a@example.com' });
  assert.equal(worse.ok, false);
  assert.equal(worse.stage, 'create');
  empty.dispose();
});

test('dispose 之后再 send 直接失败，不造 transporter', async () => {
  let made = 0;
  const guard = createSmtpGuard({
    factory: () => {
      made += 1;
      return new FakeTransporter();
    },
    logger: fakeLogger(),
    label: 'SMTP test',
  });
  guard.dispose();
  const sent = await guard.send({ to: 'a@example.com' });
  assert.equal(sent.ok, false);
  assert.equal(sent.stage, 'disposed');
  assert.equal(made, 0);
});

/* ────────────────────────────── 2. 连接池上限 ────────────────────────────── */

test('makeTransport：连接池上限写死，超时沿用原值', () => {
  const transport = makeTransport({ smtpHost: '127.0.0.1', smtpPort: 2525, user: 'u' }, 'p');
  try {
    assert.equal(transport.options.pool, true);
    assert.equal(transport.options.maxConnections, 1);
    assert.equal(transport.options.maxMessages, 50);
    assert.equal(transport.options.connectionTimeout, 30_000);
    assert.equal(transport.options.greetingTimeout, 20_000);
    assert.equal(transport.options.socketTimeout, 60_000);
    assert.equal(DEFAULT_SMTP_RETRY.maxRetries, 2, '发信比 IMAP 少一次重试');
  } finally {
    transport.close();
  }
});

/* ────────────────────────────── 3. 真 nodemailer × 假 SMTP 服务器 ────────────────────────────── */

/** 起一个只照参数演戏的本地 SMTP 服务器（只收不发，永远不发真邮件）。 */
function startFakeServer(onSocket) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    onSocket(socket);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close() {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function realTransport(port, overrides = {}) {
  return nodemailer.createTransport({
    host: '127.0.0.1',
    port,
    secure: false,
    ignoreTLS: true,
    pool: true,
    maxConnections: 1,
    maxMessages: 50,
    connectionTimeout: 500,
    greetingTimeout: 200,
    socketTimeout: 500,
    ...overrides,
  });
}

test('真 nodemailer：服务器不打招呼 → greeting 超时，ok:false，进程存活', async () => {
  const logger = fakeLogger();
  const fake = await startFakeServer(() => {
    // 故意什么都不写：greetingTimeout 会触发 ETIMEDOUT
  });
  const created = [];
  try {
    const guard = createSmtpGuard({
      factory: () => {
        const transport = realTransport(fake.port);
        created.push(transport);
        return transport;
      },
      logger,
      label: 'SMTP real',
      retry: { maxRetries: 1, baseDelayMs: 10, maxDelayMs: 20 },
      sleep: quietSleep().sleep,
    });

    let escaped;
    let sent;
    try {
      sent = await guard.send({
        from: 'fish@example.com',
        to: 'nobody@example.com',
        subject: 'dsh-email 假服务器测试',
        text: '不会真的发出去',
      });
    } catch (error) {
      escaped = error;
    }

    assert.equal(escaped, undefined, '真 nodemailer 的超时也不许抛到事件循环');
    assert.equal(sent.ok, false);
    assert.match(String(sent.error), /Greeting never received|timeout/i);
    assert.equal(sent.attempts, 2, '首发 + 1 次连接阶段重试');
    assert.equal(logger.count('warn') >= 1, true);
    guard.dispose();
  } finally {
    await fake.close();
  }
  // 走到这里说明进程没被 timeout / uncaught 掀掉
  assert.ok(created.length >= 1);
});

test('真 nodemailer：服务器打完招呼就断连 → ok:false，进程存活', async () => {
  const logger = fakeLogger();
  const fake = await startFakeServer((socket) => {
    socket.write('220 dsh-email fake ESMTP\r\n');
    socket.once('data', () => {
      // 收到 EHLO 之后直接掐掉，复现「服务器单方面断连」
      socket.destroy();
    });
  });
  try {
    const guard = createSmtpGuard({
      factory: () => realTransport(fake.port),
      logger,
      label: 'SMTP real',
      retry: { maxRetries: 1, baseDelayMs: 10, maxDelayMs: 20 },
      sleep: quietSleep().sleep,
    });

    let escaped;
    let sent;
    try {
      sent = await guard.send({
        from: 'fish@example.com',
        to: 'nobody@example.com',
        subject: 'dsh-email 假服务器测试',
        text: '不会真的发出去',
      });
    } catch (error) {
      escaped = error;
    }

    assert.equal(escaped, undefined);
    assert.equal(sent.ok, false);
    assert.equal(sent.attempts >= 1, true);
    assert.ok(logger.count('warn') >= 1, '失败要有 warn 日志');
    guard.dispose();
  } finally {
    await fake.close();
  }
});

/* ────────────────────────────── 7. 丢弃 transporter 之后的尾随 error（11-28 事故的 SMTP 版） ────────────────────────────── */

/**
 * 和 IMAP 侧同一个坑：dropTransport 先摘掉守卫的 'error' 监听、再 close()。
 * nodemailer 的连接池在关闭过程中仍可能 emit('error')；没有监听时 emit 是同步
 * throw，落在 promise 的 .catch 回调里就成没人接的 rejected promise →
 * unhandledRejection → 宿主当致命错误退出。
 */

test('close 期间 transporter 尾随的 error（发生在 promise .catch 里）不再变成 unhandledRejection', async () => {
  const logger = fakeLogger();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);

  const transport = new FakeTransporter({});
  transport.close = function close() {
    this.calls.close += 1;
    // nodemailer 的池收尾发生在 close 之后的异步链里，正是这个位置
    Promise.reject(new Error('pool teardown')).catch(() => {
      this.emit('error', smtpError('Connection closed', 'ECONNECTION'));
    });
  };
  const guard = createSmtpGuard({
    factory: () => transport,
    logger,
    label: 'SMTP test',
    retry: FAST,
    sleep: quietSleep().sleep,
  });

  const sent = await guard.send({ to: 'a@example.com', subject: 's', text: 't' });
  assert.equal(sent.ok, true);
  guard.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  process.off('unhandledRejection', onUnhandled);

  assert.deepEqual(unhandled, [], '尾随的 error 不许漏成 unhandledRejection');
  assert.equal(transport.calls.close, 1);
  assert.equal(logger.count('debug', '尾随的 error'), 1);
});

test('transporter 的 close 返回 rejected promise 时也被接住，不漏 unhandledRejection', async () => {
  const logger = fakeLogger();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);

  const transport = new FakeTransporter({});
  transport.close = function close() {
    this.calls.close += 1;
    return Promise.reject(new Error('close 内部失败'));
  };
  const guard = createSmtpGuard({
    factory: () => transport,
    logger,
    label: 'SMTP test',
    retry: FAST,
    sleep: quietSleep().sleep,
  });

  const sent = await guard.send({ to: 'a@example.com', subject: 's', text: 't' });
  assert.equal(sent.ok, true);
  guard.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off('unhandledRejection', onUnhandled);

  assert.deepEqual(unhandled, []);
  assert.equal(logger.count('debug', '关闭 transporter 时出错'), 1);
});
