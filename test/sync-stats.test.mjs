/**
 * email_sync_stats 空态显示的回归测试。
 *
 * 要证明的就一件事：pending 为空时「攒着待处理」这行不能整行消失——
 * 得明写「攒着待处理：0 封」，否则「没攒着」和「没这项信息」在输出里分不开。
 * 顺带守住非空时的老格式（「攒着待处理：id 11, 22」），别为了空态把有货的那行改坏。
 *
 * 直接跑 apply() 注册出来的真工具，临时目录建库/落状态，不联网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';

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

/** state 传 undefined 就模拟全新机器（状态文件不存在）。 */
function setup(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-email-sync-stats-'));
  const statePath = path.join(dir, 'state.json');
  if (state !== undefined) fs.writeFileSync(statePath, JSON.stringify(state), 'utf8');
  const ctx = fakeCtx();
  apply(ctx, {
    enabled: true,
    user: 'test@example.com',
    storePath: path.join(dir, 'email.db'),
    downloadDir: path.join(dir, 'attachments'),
    statePath,
    folders: ['INBOX'],
    pollMinutes: 0,
    autoHandle: false,
  });
  return { dir, tools: ctx.registered };
}

/** 取出以某前缀开头的那一行；取不到就返回 undefined。 */
const lineOf = (text, label) => text.split('\n').find((one) => one.startsWith(label));

test('pending 为空：照样出一行「攒着待处理：0 封」，不整行消失', async () => {
  const { dir, tools } = setup();
  try {
    const stats = tools.get('email_sync_stats');
    assert.ok(stats, 'email_sync_stats 没注册上');
    const out = await stats.execute({});
    assert.equal(
      lineOf(out.text, '攒着待处理：'),
      '攒着待处理：0 封',
      `空态该明写 0 封，实际输出：\n${out.text}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('状态文件里没有 pending 键，也照样出「攒着待处理：0 封」', async () => {
  // 老状态文件只有 lastPollAt/pending/lastWakeAt 之外的老键，或者干脆空对象
  const { dir, tools } = setup({ lastPollAt: 1795652101069 });
  try {
    const out = await tools.get('email_sync_stats').execute({});
    assert.equal(
      lineOf(out.text, '攒着待处理：'),
      '攒着待处理：0 封',
      `缺 pending 键时该明写 0 封，实际输出：\n${out.text}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pending 非空：老格式「攒着待处理：id 11, 22」不变', async () => {
  const { dir, tools } = setup({ pending: [11, 22] });
  try {
    const out = await tools.get('email_sync_stats').execute({});
    assert.equal(
      lineOf(out.text, '攒着待处理：'),
      '攒着待处理：id 11, 22',
      `有货时格式不该变，实际输出：\n${out.text}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
