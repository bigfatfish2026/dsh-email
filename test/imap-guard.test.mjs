/**
 * IMAP 守卫层的单测。
 *
 * 要证明的四件事：
 *
 *   1. 对照：没挂 'error' 监听的 EventEmitter 收到 emit('error') 会**同步抛**
 *      （这就是 11-19 05:03 那次 uncaught 的机制）；挂上守卫后不抛，且同一连接的
 *      重复 error 只播报一次。
 *   2. connect 阶段抛 ETIMEOUT：不冒到顶层，按退避重连且次数有上限，最终返回
 *      {ok:false} 而不是抛。
 *   3. 连接建立之后 socket 超时 emit('error')（事故真实形态）：不抛，日志一条，
 *      重连被调度且到上限就停，不无限刷。
 *   4. 正常路径不受影响：一次连通、一次 logout、零重连、没有 warn。
 *
 * 另外用真的 syncFolder 跑一遍装配：factory 注入假 client，验证业务层拿不到异常。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { ImapFlow } from 'imapflow';
import { attachImapListeners, backoffMs, createImapGuard, DEFAULT_RETRY } from '../lib/imap-guard.js';

/* ────────────────────────────── 测试替身 ────────────────────────────── */

function timeoutError() {
  const error = new Error('Socket timeout');
  error.code = 'ETIMEOUT';
  return error;
}

function fakeLogger() {
  const lines = [];
  const record = (level) => (message) => lines.push({ level, message: String(message) });
  return {
    lines,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    count(level, needle) {
      return lines.filter(
        (one) => one.level === level && (needle === undefined || one.message.includes(needle)),
      ).length;
    },
  };
}

function fakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    size: () => pending.size,
    delays: () => [...pending.values()].map((one) => one.ms),
    /** 敲掉最早排的那个定时器，等它那轮重连跑完 */
    async fire() {
      const first = pending.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      pending.delete(id);
      await entry.fn();
      return true;
    },
  };
}

/** imapflow client 的最小替身：只实现守卫和业务用到的那几个方法。 */
class FakeClient extends EventEmitter {
  constructor(behaviour = {}) {
    super();
    this.behaviour = behaviour;
    this.calls = { connect: 0, logout: 0, close: 0, lock: 0, search: 0, fetchOne: 0 };
  }

  async connect() {
    this.calls.connect += 1;
    if (this.behaviour.connectError) throw this.behaviour.connectError;
    if (typeof this.behaviour.onConnect === 'function') await this.behaviour.onConnect(this);
  }

  async logout() {
    this.calls.logout += 1;
  }

  close() {
    this.calls.close += 1;
  }

  getMailboxLock() {
    this.calls.lock += 1;
    if (this.behaviour.lockError) return Promise.reject(this.behaviour.lockError);
    return Promise.resolve({ release: () => {} });
  }

  async search() {
    this.calls.search += 1;
    if (this.behaviour.searchError) throw this.behaviour.searchError;
    return this.behaviour.uids ?? [];
  }

  async fetchOne() {
    this.calls.fetchOne += 1;
    return null;
  }
}

const FAST_RETRY = { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 40 };

function quietSleep() {
  const waited = [];
  const sleep = async (ms) => {
    waited.push(ms);
  };
  return { waited, sleep };
}

/* ────────────────────────────── 1. 机制对照 ────────────────────────────── */

test('对照：裸 EventEmitter 收到 error 会同步抛，挂上守卫后不抛且只播报一次', () => {
  const bare = new EventEmitter();
  assert.throws(
    () => bare.emit('error', timeoutError()),
    /Socket timeout/,
    '没有 error 监听时 emit(error) 必须同步抛——这就是 05:03 那条 uncaught 的来源',
  );

  const logger = fakeLogger();
  const guarded = new EventEmitter();
  const watch = attachImapListeners(guarded, { logger, label: 'imap test' });

  assert.doesNotThrow(() => guarded.emit('error', timeoutError()));
  assert.equal(logger.count('warn', 'ETIMEOUT'), 1, '首次 error 记一条 warn，带上 code');
  assert.equal(watch.state.errors, 1);

  // 同一连接的后续 error（NOOP 恢复再失败之类）不再刷 warn
  assert.doesNotThrow(() => guarded.emit('error', timeoutError()));
  assert.equal(logger.count('warn'), 1, '重复 error 不再记 warn');
  assert.equal(watch.state.errors, 2);

  assert.doesNotThrow(() => guarded.emit('close'));
  assert.equal(watch.state.closed, true);
  watch.detach();
});

test('监听器挂上后 detach 掉，再 emit 又会抛（证明守卫靠的是监听本身）', () => {
  const client = new EventEmitter();
  const watch = attachImapListeners(client, { logger: fakeLogger(), label: 'imap test' });
  watch.detach();
  assert.throws(() => client.emit('error', timeoutError()), /Socket timeout/);
});

/* ────────────────────────────── 2. connect 阶段 ETIMEOUT ────────────────────────────── */

test('connect 抛 ETIMEOUT：不冒到顶层，重连 3 次封顶后返回 ok:false', async () => {
  const logger = fakeLogger();
  const { waited, sleep } = quietSleep();
  const made = [];
  const factory = () => {
    const client = new FakeClient({ connectError: timeoutError() });
    made.push(client);
    return client;
  };
  const guard = createImapGuard({
    factory,
    logger,
    label: 'imap test',
    retry: FAST_RETRY,
    sleep,
  });

  let escaped;
  let result;
  try {
    result = await guard.connect();
  } catch (error) {
    escaped = error;
  }

  assert.equal(escaped, undefined, 'connect 失败不能抛到调用方');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'ETIMEOUT');
  assert.equal(made.length, 1 + FAST_RETRY.maxRetries, '首发 + 3 次重连，就这么多，不无限试');
  assert.deepEqual(waited, [10, 20, 40], '指数退避：10 / 20 / 40ms');
  assert.equal(guard.stats().connects, 0);
  assert.equal(guard.stats().failures, 4);
  assert.ok(
    logger.count('warn', '已到上限') === 1,
    '到上限时要有一条明确的放弃日志，但不能刷屏',
  );

  // 每个造出来的 client 都被关掉了，没有泄漏连接
  for (const client of made) assert.equal(client.calls.close, 1);

  guard.dispose();
});

/* ────────────────────────────── 3. 连接后 socket 超时 ────────────────────────────── */

test('连接后 emit(ETIMEOUT)：不抛、日志一条、重连按退避调度且到上限即停', async () => {
  const logger = fakeLogger();
  const timers = fakeTimers();
  const made = [];
  let first = true;
  const factory = () => {
    const behaviour = first ? {} : { connectError: timeoutError() };
    first = false;
    const client = new FakeClient(behaviour);
    made.push(client);
    return client;
  };
  const guard = createImapGuard({
    factory,
    logger,
    label: 'imap test',
    retry: FAST_RETRY,
    timers,
    sleep: async () => {},
  });

  const conn = await guard.connect();
  assert.equal(conn.ok, true);
  assert.equal(guard.state(), 'ready');
  assert.equal(timers.size(), 0, '正常连通时不该排任何重连');

  const client = guard.client();
  // 事故现场：socket 超时，imapflow 内部同步 emit('error', err)
  assert.doesNotThrow(() => client.emit('error', timeoutError()), '守卫必须接住，不许冒出去');
  assert.equal(logger.count('warn', 'ETIMEOUT'), 1, '这一次错误只记一条 warn');
  assert.equal(guard.pendingReconnect(), true, '要排一次重连');
  assert.deepEqual(timers.delays(), [10], '第一次重连退避 10ms');

  // 之后每次重连都失败：第三次之后再排就该停
  await timers.fire(); // 第 1 次重连，失败，排下一次
  assert.deepEqual(timers.delays(), [20]);
  await timers.fire(); // 第 2 次，失败
  assert.deepEqual(timers.delays(), [40]);
  await timers.fire(); // 第 3 次，失败 → 到上限
  assert.equal(timers.size(), 0, '到上限后不再排重连');
  assert.equal(guard.stats().reconnects, 3, '重连计数正好 3 次');
  assert.equal(made.length, 4, '1 个原始连接 + 3 次重连');
  assert.equal(guard.state(), 'failed');
  assert.equal(logger.count('warn', '已到上限'), 1);

  // 再抛一次也不会重新开始刷
  const last = guard.client();
  if (last) assert.doesNotThrow(() => last.emit('error', timeoutError()));
  assert.equal(timers.size(), 0, '到上限后即使再有 error 也不排重连');

  guard.dispose();
  assert.equal(timers.size(), 0, 'dispose 清掉所有退避定时器');
});

/* ────────────────────────────── 4. 正常路径 ────────────────────────────── */

test('正常路径：一次连通、一次 logout、零重连、没有 warn', async () => {
  const logger = fakeLogger();
  const timers = fakeTimers();
  const client = new FakeClient({});
  const guard = createImapGuard({
    factory: () => client,
    logger,
    label: 'imap test',
    retry: FAST_RETRY,
    timers,
    sleep: async () => {},
  });

  const conn = await guard.connect();
  assert.equal(conn.ok, true);
  assert.equal(client.calls.connect, 1);

  const safe = await guard.safe('search', () => client.search({ all: true }, { uid: true }));
  assert.equal(safe.ok, true);
  assert.deepEqual(safe.value, []);

  await guard.logout();
  assert.equal(client.calls.logout, 1);
  assert.equal(guard.stats().reconnects, 0);
  assert.equal(logger.count('warn'), 0, '顺利路径不该有 warn');
  assert.equal(logger.count('error'), 0);
  assert.equal(timers.size(), 0);

  guard.dispose();
});

test('业务体里抛错：safe / withClient 都只返 {ok:false}，不往外抛', async () => {
  const logger = fakeLogger();
  const client = new FakeClient({});
  const guard = createImapGuard({
    factory: () => client,
    logger,
    label: 'imap test',
    retry: FAST_RETRY,
    sleep: async () => {},
  });

  const bad = await guard.safe('fetchOne', () => {
    throw timeoutError();
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'ETIMEOUT');

  const worse = await guard.withClient('fetch', () => {
    throw timeoutError();
  });
  assert.equal(worse.ok, false);
  assert.equal(worse.stage, 'fetch');

  guard.dispose();
});

test('dispose 之后 connect 直接返回失败，不再造 client', async () => {
  const made = [];
  const guard = createImapGuard({
    factory: () => {
      const client = new FakeClient({});
      made.push(client);
      return client;
    },
    logger: fakeLogger(),
    label: 'imap test',
    retry: FAST_RETRY,
    sleep: async () => {},
  });
  guard.dispose();
  const result = await guard.connect();
  assert.equal(result.ok, false);
  assert.equal(made.length, 0);
});

test('factory 抛错也被接住，按一次连接失败处理', async () => {
  const logger = fakeLogger();
  const { waited, sleep } = quietSleep();
  const guard = createImapGuard({
    factory: () => {
      throw new Error('没装依赖');
    },
    logger,
    label: 'imap test',
    retry: { maxRetries: 1, baseDelayMs: 5, maxDelayMs: 5 },
    sleep,
  });
  const result = await guard.connect();
  assert.equal(result.ok, false);
  assert.match(result.error.message, /没装依赖/);
  assert.deepEqual(waited, [5]);
  assert.equal(logger.count('warn', '创建 client 失败'), 2, '首发 + 1 次重连各记一条');
  guard.dispose();
});

/* ────────────────────────────── 5. 真装配：syncFolder ────────────────────────────── */

test('syncFolder 接上守卫：连接期间 socket 超时不抛，业务降级为 ok:true 的空同步', async () => {
  const { syncFolder } = await import('../lib/mail.js');
  const logger = fakeLogger();
  const timers = fakeTimers();
  const clients = [];
  const factory = () => {
    const client = new FakeClient({ uids: [] });
    if (clients.length === 0) {
      // 事故形态：连上之后 socket 静默超时，imapflow 同步 emit('error')
      client.behaviour.onConnect = async (one) => {
        one.emit('error', timeoutError());
      };
    }
    clients.push(client);
    return client;
  };
  const store = {
    lastUid: () => 0,
    has: () => false,
    put: () => true,
    setMeta: () => {},
  };

  let escaped;
  let result;
  try {
    result = await syncFolder({
      store,
      cfg: {},
      pass: 'fake-pass',
      folder: 'INBOX',
      limit: 5,
      logger,
      factory,
      retry: FAST_RETRY,
      timers,
      sleep: async () => {},
    });
  } catch (error) {
    escaped = error;
  }

  assert.equal(escaped, undefined, 'syncFolder 不许把 IMAP 错误抛给调用方');
  assert.equal(result.ok, true, '连接被守卫重建后这一拍照样跑完');
  assert.equal(result.folder, 'INBOX');
  assert.equal(logger.count('warn', 'ETIMEOUT'), 1, 'error 事件只记一条');
  assert.ok(clients.length >= 2, 'error 之后必须换新连接，不能拿死连接继续用');
});

test('syncFolder 连不上时返回 ok:false 和原因，调用方不需要 try', async () => {
  const { syncFolder } = await import('../lib/mail.js');
  const logger = fakeLogger();
  const factory = () => new FakeClient({ connectError: timeoutError() });
  const store = { lastUid: () => 0, has: () => false, put: () => true, setMeta: () => {} };

  const result = await syncFolder({
    store,
    cfg: {},
    pass: 'fake-pass',
    folder: 'INBOX',
    limit: 5,
    logger,
    factory,
    retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 },
    sleep: async () => {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.folder, 'INBOX');
  assert.equal(result.added, 0);
  assert.equal(result.lastUid, 0);
  assert.match(result.error, /Socket timeout/);
});

/* ────────────────────────────── 6. 退避函数 ────────────────────────────── */

test('backoffMs：指数增长并封顶 maxDelayMs', () => {
  assert.equal(backoffMs(1, DEFAULT_RETRY), 1000);
  assert.equal(backoffMs(2, DEFAULT_RETRY), 2000);
  assert.equal(backoffMs(3, DEFAULT_RETRY), 4000);
  assert.equal(backoffMs(4, DEFAULT_RETRY), 8000);
  assert.equal(backoffMs(9, DEFAULT_RETRY), 8000, '封顶，不许指数爆表');
  assert.equal(backoffMs(0, DEFAULT_RETRY), 1000, '非法 attempt 按第一次算');
});

/* ────────────────────────────── 7. 丢弃连接之后的尾随 error（11-28 05:09 事故） ────────────────────────────── */

/**
 * 事故形态：connectOnce 的 catch 里 dropClient() 先摘掉守卫自己的 'error' 监听、
 * 再 close()。close() 会把还挂着的命令用 NoConnection 拒掉（imap-flow.js:2683），
 * imapflow 的 beginSession 随后 emit('error', NoConnection)（imap-flow.js:2020/664）。
 * EventEmitter 没有监听时 emit 是同步 throw；这个 throw 落在 promise 的 .catch 回调里
 * 就变成没人接的 rejected promise → unhandledRejection → 宿主当致命错误，整个进程退出。
 */

function connectionLostError() {
  const error = new Error('Connection not available');
  error.code = 'NoConnection';
  error.rejectedFrom = 'pendingRequest';
  return error;
}

test('close 期间尾随的 error（发生在 promise .catch 里）不再变成 unhandledRejection', async () => {
  const logger = fakeLogger();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);

  const client = new FakeClient({ connectError: timeoutError() });
  client.close = function close() {
    this.calls.close += 1;
    // imapflow 的 emit 发生在 startSession().catch(...) 里，正是这个位置：
    // 没有监听时同步 throw，会把 .catch 的返回值变成 rejected promise。
    Promise.reject(new Error('session failed')).catch(() => {
      this.emit('error', connectionLostError());
    });
  };

  const guard = createImapGuard({
    factory: () => client,
    logger,
    label: 'imap test',
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
    sleep: async () => {},
  });

  let escaped;
  try {
    await guard.connect();
  } catch (error) {
    escaped = error;
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  process.off('unhandledRejection', onUnhandled);

  assert.equal(escaped, undefined, 'connect 不许抛');
  assert.deepEqual(unhandled, [], '尾随的 NoConnection 不许漏成 unhandledRejection');
  assert.equal(client.calls.close, 1);
  assert.equal(logger.count('debug', '尾随的 error'), 1, '兜底监听要留一条 debug，别静默吞掉');
  assert.equal(logger.count('debug', 'NoConnection'), 1);

  guard.dispose();
});

test('close 返回 rejected promise 时也被接住，不漏 unhandledRejection', async () => {
  const logger = fakeLogger();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);

  const client = new FakeClient({ connectError: timeoutError() });
  client.close = function close() {
    this.calls.close += 1;
    return Promise.reject(new Error('close 内部失败'));
  };

  const guard = createImapGuard({
    factory: () => client,
    logger,
    label: 'imap test',
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
    sleep: async () => {},
  });

  const result = await guard.connect();
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off('unhandledRejection', onUnhandled);

  assert.equal(result.ok, false);
  assert.deepEqual(unhandled, []);
  assert.equal(logger.count('debug', '关闭旧连接时出错'), 1);
  guard.dispose();
});

test('真 imapflow：LOGIN 挂在半路时连接出错，close 引发的 NoConnection 不漏到宿主', async () => {
  const sockets = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    socket.write('* OK fake ready\r\n');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      let index;
      while ((index = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, index);
        buf = buf.slice(index + 2);
        const space = line.indexOf(' ');
        const tag = line.slice(0, space);
        const command = line.slice(space + 1).toUpperCase();
        if (command.startsWith('CAPABILITY')) {
          socket.write(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
        } else if (command.startsWith('LOGIN')) {
          // 不回：LOGIN 请求留在 requestTagMap 里，等 close() 用 NoConnection 拒
        } else if (command.startsWith('LOGOUT')) {
          socket.write(`* BYE bye\r\n${tag} OK done\r\n`);
        } else {
          socket.write(`${tag} OK done\r\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const logger = fakeLogger();
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);

  const guard = createImapGuard({
    factory: () =>
      new ImapFlow({
        host: '127.0.0.1',
        port,
        secure: false,
        auth: { user: 'u', pass: 'p' },
        logger: false,
      }),
    logger,
    label: 'imap test',
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
    sleep: async () => {},
  });

  try {
    const pending = guard.connect();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(guard.client(), '这时 connect 应该还在等 LOGIN 回包');
    // 事故形态：连接层报错，守卫 onError → dropClient → 摘监听 → close()
    guard.client().emit('error', timeoutError());
    const result = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve('pending'), 500)),
    ]);
    assert.notEqual(result, 'pending', 'connect 必须收敛，不能挂死');
    assert.equal(result.ok, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(
      unhandled.map((one) => `${one?.code}:${one?.message}`),
      [],
      'close 引发的 NoConnection 不许冒到宿主',
    );
    assert.ok(logger.count('warn', '连接失败') >= 1, '失败要留 warn');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    guard.dispose();
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
