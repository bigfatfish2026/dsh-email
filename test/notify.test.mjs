/**
 * 外部通知命令（lib/notify.js）单测。
 *
 * 复现 2026-11-16 的静默失败：notify.sh 不存在（ENOENT），旧代码 `execFile(cmd, args, () => {})`
 * 把 error 直接丢了。这里证明现在：
 *   · 不存在的命令 → warn 带 command / errno / stderr，返回 ok:false，不抛；
 *   · 命令写到 stderr 并非零退出 → warn 里能看到 stderr 前 200 字；
 *   · 超时会被杀掉并返回失败（上限 15s，测试里用 100ms）；
 *   · 成功路径 ok:true。
 * 只用 /bin/sh 与本机进程，不联网、不碰凭据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runNotifyCommand, stderrHead, STDERR_HEAD } from '../lib/notify.js';

function fakeLogger() {
  const lines = [];
  return {
    lines,
    warn: (message) => lines.push(String(message)),
    debug: (message) => lines.push(String(message)),
    count(needle) {
      return lines.filter((one) => one.includes(needle)).length;
    },
  };
}

test('不存在的命令：warn 带 command/errno/stderr，返回 ok:false，不抛', async () => {
  const logger = fakeLogger();
  const result = await runNotifyCommand({
    command: '/nonexistent/dsh-email-notify-xyz.sh',
    args: ['新邮件 1 封｜测试'],
    logger,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'ENOENT');
  assert.equal(result.errno, -2, 'Linux 上 ENOENT 的 errno 是 -2');
  assert.equal(result.command, '/nonexistent/dsh-email-notify-xyz.sh');
  assert.match(result.error, /ENOENT|no such file/i);
  assert.equal(logger.count('/nonexistent/dsh-email-notify-xyz.sh'), 1, 'warn 里要能看见命令路径');
  assert.equal(logger.count('errno=-2'), 1, 'warn 里要能看见 errno');
  assert.equal(logger.count('stderr='), 1);
});

test('命令非零退出并写 stderr：stderr 前 200 字进日志与返回值', async () => {
  const logger = fakeLogger();
  const result = await runNotifyCommand({
    command: '/bin/sh',
    args: ['-c', 'echo "推送接口 502" >&2; exit 3'],
    logger,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, '3');
  assert.equal(result.stderr, '推送接口 502');
  assert.equal(logger.count('推送接口 502'), 1);
  assert.equal(logger.count('errno=3'), 1);
});

test('stderr 只取前 200 字，换行压平', () => {
  const long = `${'x'.repeat(150)}\n${'y'.repeat(150)}`;
  const head = stderrHead(long);
  assert.equal(head.length, STDERR_HEAD);
  assert.equal(head.includes('\n'), false);
});

test('超时：命令被 kill，返回 ok:false 且带 signal', async () => {
  const logger = fakeLogger();
  const started = Date.now();
  const result = await runNotifyCommand({
    command: '/bin/sh',
    args: ['-c', 'sleep 5'],
    logger,
    timeoutMs: 100,
  });
  assert.equal(result.ok, false);
  assert.equal(result.signal, 'SIGTERM');
  assert.ok(Date.now() - started < 3000, '超时上限生效，最多等 100ms 左右');
  assert.equal(logger.count('signal=SIGTERM'), 1);
});

test('成功路径：ok:true，不写 warn', async () => {
  const logger = fakeLogger();
  const result = await runNotifyCommand({
    command: '/bin/sh',
    args: ['-c', 'printf ok'],
    logger,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'ok');
  assert.equal(logger.lines.filter((one) => one.includes('通知命令失败')).length, 0);
});

test('空命令 / execFile 同步抛：返回失败结构，不往外冒', async () => {
  const logger = fakeLogger();
  const empty = await runNotifyCommand({ command: '', logger });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /notifyCommand/);

  const thrown = await runNotifyCommand({
    command: 'whatever',
    logger,
    execFile: () => {
      throw new Error('args 非法');
    },
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /args 非法/);
  assert.equal(logger.count('通知命令失败'), 2);
});
