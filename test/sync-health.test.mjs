/**
 * 同步健康记账的单测。要证明的就一件事：pending 为空时，「没来信」和「连不上」
 * 在状态文件里分得开，而且这个结论能活过一次重启。
 *
 *   · 成功一轮 → lastOkAt 刷新，失败痕迹清掉，老键一个不丢；
 *   · 失败一轮 → lastErrorAt/lastError 落盘，failStreak 累加，lastOkAt 不动；
 *   · 失败一轮后重启（JSON 过一遍）→ 还能看出上一次失败；
 *   · 失败后恢复 → 计数归零、错误清掉，success 时间前进；
 *   · 老状态文件（只有 lastPollAt/pending/lastWakeAt）读得动、不抛；
 *   · 错误文本压成一行、截断，空错误有占位文案。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HEALTH_KEYS,
  MAX_ERROR_CHARS,
  markSyncFail,
  markSyncOk,
  readSyncHealth,
  recordRound,
  syncHealthLine,
} from '../lib/sync-health.js';

const T0 = Date.parse('2026-11-19T09:30:00+08:00');
const MIN = 60_000;

/** 升级前那次 IMAP socket timeout 时状态文件的真实形状。 */
const legacyState = () => ({
  lastPollAt: 1795652101069,
  pending: [],
  lastWakeAt: 1795525203062,
});

test('成功一轮：刷新 lastOkAt、计数归零、清掉失败痕迹，老键原样保留', () => {
  const state = legacyState();
  recordRound(state, { problems: [], at: T0 });

  assert.equal(state.lastOkAt, T0);
  assert.equal(state.failStreak, 0);
  assert.ok(!('lastError' in state), '成功后不该留着上次的 lastError');
  assert.ok(!('lastErrorAt' in state), '成功后不该留着上次的 lastErrorAt');

  // 老键一个不许删、一个不许改意思
  assert.equal(state.lastPollAt, 1795652101069);
  assert.deepEqual(state.pending, []);
  assert.equal(state.lastWakeAt, 1795525203062);

  const h = readSyncHealth(state);
  assert.equal(h.status, 'ok');
  assert.equal(h.lastOkAt, T0);
  assert.equal(h.lastError, null);
  assert.match(syncHealthLine(state, T0 + 5 * MIN), /同步健康：正常（连得上）｜最近成功 2026-11-19 09:30（5 分钟前）/);
});

test('失败一轮：lastErrorAt/lastError 落盘，failStreak 累加，lastOkAt 不动', () => {
  const state = legacyState();
  // 先有一拍成功，再断
  recordRound(state, { problems: [], at: T0 - 30 * MIN });
  recordRound(state, { problems: ['INBOX：socket timeout (ETIMEDOUT)'], at: T0 });
  recordRound(state, { problems: ['INBOX：socket timeout (ETIMEDOUT)', '已发送：connection closed'], at: T0 + 15 * MIN });

  assert.equal(state.failStreak, 2);
  assert.equal(state.lastErrorAt, T0 + 15 * MIN);
  assert.equal(state.lastError, 'INBOX：socket timeout (ETIMEDOUT)；已发送：connection closed');
  assert.equal(state.lastOkAt, T0 - 30 * MIN, '断了以后 lastOkAt 不能被刷');

  const h = readSyncHealth(state);
  assert.equal(h.status, 'failing');
  assert.equal(h.failStreak, 2);
  assert.equal(h.lastErrorAt, T0 + 15 * MIN);
  assert.equal(h.lastErrorAt > h.lastOkAt, true, '失败时间必须晚于上次成功，才看得出断了多久');
});

test('失败一轮后重启：序列化过一遍文档，仍能看出上一次失败', () => {
  const state = legacyState();
  recordRound(state, { problems: ['INBOX：socket timeout (ETIMEDOUT)'], at: T0 });
  // 重启 = saveState 写 json → 下次启动 JSON.parse 读回来
  const restored = JSON.parse(JSON.stringify(state));

  const h = readSyncHealth(restored);
  assert.equal(h.status, 'failing');
  assert.equal(h.failStreak, 1);
  assert.equal(h.lastErrorAt, T0);
  assert.equal(h.lastError, 'INBOX：socket timeout (ETIMEDOUT)');
  assert.equal(restored.lastPollAt, 1795652101069);

  const line = syncHealthLine(restored, T0 + 10 * MIN);
  assert.match(line, /同步健康：同步失败（连不上）｜连续 1 拍/);
  assert.match(line, /最近失败 2026-11-19 09:30（10 分钟前）：INBOX：socket timeout \(ETIMEDOUT\)/);
  assert.match(line, /上次成功：这次启动后还没有/);
});

test('失败后恢复：错误清掉、计数归零、成功时间往前走，pending 明细不受影响', () => {
  const state = { ...legacyState(), pending: [12, 34] };
  recordRound(state, { problems: ['INBOX：socket timeout'], at: T0 });
  assert.equal(readSyncHealth(state).status, 'failing');

  recordRound(state, { problems: [], at: T0 + 15 * MIN });
  const h = readSyncHealth(state);
  assert.equal(h.status, 'ok');
  assert.equal(h.failStreak, 0);
  assert.equal(h.lastError, null);
  assert.equal(h.lastErrorAt, null);
  assert.equal(h.lastOkAt, T0 + 15 * MIN);
  assert.deepEqual(state.pending, [12, 34], '健康记账不该动 pending');
  assert.match(syncHealthLine(state, T0 + 20 * MIN), /正常（连得上）/);
});

test('错误文本：压成一行、超长截断、空值有占位', () => {
  const state = {};
  markSyncFail(state, `socket timeout\r\n    at imapflow/lib/x.js:1:1\n${'x'.repeat(400)}`, T0);
  assert.equal(state.lastError.includes('\n'), false);
  assert.equal(state.lastError.includes('\r'), false);
  assert.equal([...state.lastError].length, MAX_ERROR_CHARS + 1); // 正文 + 省略号
  assert.equal(state.lastError.endsWith('…'), true);

  const blank = {};
  markSyncFail(blank, '   ', T0);
  assert.equal(blank.lastError, '（没给出错误信息）');

  const nothing = {};
  markSyncFail(nothing, undefined, T0);
  assert.equal(nothing.lastError, '（没给出错误信息）');
});

test('老状态文件：三键齐全但没有健康字段，读得动、不抛、不把老键读丢', () => {
  const state = legacyState();
  const snapshot = JSON.stringify(state);
  const h = readSyncHealth(state);
  assert.equal(h.status, 'never');
  assert.equal(h.failStreak, 0);
  assert.equal(h.lastOkAt, null);
  assert.equal(h.lastErrorAt, null);
  assert.equal(h.lastError, null);
  assert.equal(JSON.stringify(state), snapshot, '只读规范化不该改状态对象');

  const line = syncHealthLine(state, 1795652101069 + 60 * MIN);
  assert.match(line, /同步健康：没有成功记录｜上一拍 2026-11-26/);
  assert.match(line, /老状态文件/);

  // 空白状态（文件不存在，apply 里 catch 成 {}）也不能炸
  assert.equal(syncHealthLine({}), '同步健康：还没跑过（既没有成功也没有失败记录）');
});

test('failStreak 脏值（字符串 / 负数 / NaN）当 0 起算，健康字段名单对得上', () => {
  const state = { failStreak: '3' };
  markSyncFail(state, 'x', T0);
  assert.equal(state.failStreak, 4);

  const bad = { failStreak: 'abc' };
  markSyncFail(bad, 'x', T0);
  assert.equal(bad.failStreak, 1);

  const negative = { failStreak: -5 };
  markSyncFail(negative, 'x', T0);
  assert.equal(negative.failStreak, 1);

  const state2 = {};
  markSyncOk(state2, T0);
  markSyncFail(state2, 'boom', T0);
  for (const key of Object.keys(state2)) {
    assert.ok(HEALTH_KEYS.includes(key), `写出来的键 ${key} 不在 HEALTH_KEYS 名单里`);
  }
  for (const key of ['lastOkAt', 'lastErrorAt', 'lastError', 'failStreak']) {
    assert.ok(HEALTH_KEYS.includes(key));
  }
});
