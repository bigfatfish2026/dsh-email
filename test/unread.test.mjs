/**
 * 未读显示与已读回写（lib/index.js listLine / email_read）的回归测试。
 *
 * 要证明两条：
 *   · email_search 列未读信时行首带「● 」，已读信不带；
 *   · email_read 读一封后库里 seen=1，同一封再列出来前缀消失。
 *
 * 直接用 apply() 注册出来的真工具跑，不为了测试单独导出 listLine；
 * 临时目录建库，不碰生产 email.db，也不联网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { MailStore } from '../lib/mail.js';

/** 未读前缀；跟 lib/index.js 的 listLine 保持一致。 */
const UNREAD = '● ';

/** apply() 只要这么点 ctx：注册工具、logger、事件/服务探测（本用例都走不到）。 */
function fakeCtx() {
  const registered = new Map();
  return {
    registered,
    tools: {
      register(tool) {
        registered.set(tool.name, tool);
      },
    },
    logger: { info() {}, warn() {}, debug() {} },
    agents: { get: () => undefined },
    on() {},
    get: () => undefined,
    effect: (fn) => fn(),
  };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-email-unread-'));
  const storePath = path.join(dir, 'email.db');
  const ctx = fakeCtx();
  apply(ctx, {
    enabled: true,
    user: 'test@example.com',
    storePath,
    downloadDir: path.join(dir, 'attachments'),
    statePath: path.join(dir, 'state.json'),
    folders: ['INBOX'],
    pollMinutes: 0,
    autoHandle: false,
  });
  const store = new MailStore(storePath);
  return { dir, storePath, store, tools: ctx.registered };
}

/** 从列表行末尾的「｜id N」拿 id */
function idOf(line) {
  const m = /｜id (\d+)$/.exec(line);
  assert.ok(m, `列表行里没找到 id：${line}`);
  return Number(m[1]);
}

test('未读邮件列表带「● 」前缀，email_read 之后同一封再列出不带前缀', async () => {
  const { dir, store, tools } = setup();
  try {
    const now = Date.parse('2026-11-27T10:00:00+08:00');
    store.put({
      folder: 'INBOX',
      uid: 1,
      msgid: '<u1@test>',
      thread: '<u1@test>',
      from_addr: 'sender@example.com',
      from_name: '发件人',
      to_addrs: 'test@example.com',
      subject: '未读的信',
      date_ts: now,
      snippet: '正文',
      body_text: '这封还没读',
      seen: false,
    });
    store.put({
      folder: 'INBOX',
      uid: 2,
      msgid: '<u2@test>',
      thread: '<u2@test>',
      from_addr: 'sender@example.com',
      from_name: '发件人',
      to_addrs: 'test@example.com',
      subject: '已读的信',
      date_ts: now - 60_000,
      snippet: '正文',
      body_text: '这封读过了',
      seen: true,
    });

    const search = tools.get('email_search');
    assert.ok(search, 'email_search 没注册上');

    const listed = await search.execute({ query: '' });
    const before = listed.text.split('\n');
    const unreadLine = before.find((line) => line.includes('未读的信'));
    const readLine = before.find((line) => line.includes('已读的信'));
    assert.ok(unreadLine && readLine, `两封都该列出来：${listed.text}`);
    assert.ok(unreadLine.startsWith(UNREAD), `未读行该带前缀：${unreadLine}`);
    assert.ok(!readLine.startsWith(UNREAD), `已读行不该带前缀：${readLine}`);

    const id = idOf(unreadLine);
    assert.equal(store.get(id).seen, 0, '读之前库里该是未读');

    const read = tools.get('email_read');
    assert.ok(read, 'email_read 没注册上');
    const opened = await read.execute({ id: String(id) });
    assert.equal(opened.subject, '未读的信');
    assert.equal(store.get(id).seen, 1, 'email_read 之后库里该标已读');

    const again = await search.execute({ query: '' });
    const after = again.text.split('\n').find((line) => line.includes('未读的信'));
    assert.ok(after, `再列一次也该有这封：${again.text}`);
    assert.ok(!after.startsWith(UNREAD), `已读之后前缀该消失：${after}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读不存在的 id 照旧报错，且不误标别的行', async () => {
  const { dir, store, tools } = setup();
  try {
    store.put({
      folder: 'INBOX',
      uid: 7,
      msgid: '<u7@test>',
      thread: '<u7@test>',
      from_addr: 'sender@example.com',
      from_name: '发件人',
      to_addrs: 'test@example.com',
      subject: '另一封',
      date_ts: Date.parse('2026-11-27T09:00:00+08:00'),
      snippet: '正文',
      body_text: '正文',
      seen: false,
    });
    const read = tools.get('email_read');
    await assert.rejects(() => read.execute({ id: '999999' }), /没有 id=999999/);

    const listed = await tools.get('email_search').execute({ query: '' });
    const line = listed.text.split('\n').find((one) => one.includes('另一封'));
    assert.ok(line && line.startsWith(UNREAD), `另一封仍该是未读：${listed.text}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
