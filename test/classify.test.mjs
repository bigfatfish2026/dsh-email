/**
 * 新信分诊（lib/classify.js）单测。
 *
 * 复现 2026-11-27 那次白打扰：网易「账号安全通知」其实是推广 App 的营销信，
 * wakeKeywords 命中「安全」就把主会话叫醒了。这里证明分诊层能把它判成 mute，
 * 且判不出来的时候一律回落 know（宁推不漏）。
 *
 * 六条路径：
 *   · 三档解析，且返回顺序打乱时仍按题号取；
 *   · 超时 → 整批没有结论（tier:null），调用方会按 know 推；
 *   · 低置信度的 mute 降成 know（settleTier）；
 *   · 解析失败：坏 JSON / choice 不在候选 / 概率键不齐；
 *   · 非 2xx 与 fetch 自己抛错；
 *   · 配置归一化与 prompt 截断。
 * 全程用注入的假 fetch，不联网、不碰凭据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BODY_CHARS,
  CLASSIFIER_DEFAULTS,
  CRITERIA,
  TIERS,
  buildQuestion,
  classifierCfgOf,
  createClassifier,
  settleTier,
} from '../lib/classify.js';

function fakeLogger() {
  const lines = [];
  return {
    lines,
    info: (message) => lines.push(String(message)),
    debug: (message) => lines.push(String(message)),
    warn: (message) => lines.push(String(message)),
    count(needle) {
      return lines.filter((one) => one.includes(needle)).length;
    },
  };
}

/** 一档答案：给 choice 和 confidence，probabilities 按 confidence 自洽 */
function answerOf(choice, confidence) {
  const rest = (1 - confidence) / (TIERS.length - 1);
  const probabilities = {};
  for (const tier of TIERS) probabilities[tier] = tier === choice ? confidence : rest;
  return { choice, confidence, probabilities, type: 'choice' };
}

/** 假 fetch：记录请求，按 handler 回；handler 可以抛（模拟超时/断网） */
function fakeFetch(handler) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, options) => {
      const parsed = { url, body: JSON.parse(options.body), signal: options.signal };
      calls.push(parsed);
      return handler(parsed, calls.length - 1);
    },
  };
}

function jsonResponder(answers) {
  return async () => ({ status: 200, json: async () => ({ answers }) });
}

const MAILS = [
  { id: 58, from: '网易邮箱 <safe@service.netease.com>', subject: '网易邮箱账号安全通知', text: '推荐使用网易邮箱大师…' },
  { id: 59, from: 'HR 王女士 <hr@acme.com>', subject: '面试邀约：周四下午三点', text: '想约您周四下午三点线上面试' },
  { id: 60, from: 'GitHub <noreply@github.com>', subject: '[acme/repo] Your build failed', text: 'Build #1234 failed on main' },
];

test('三档解析：返回顺序打乱时仍按题号取（q3,q1,q2）', async () => {
  const logger = fakeLogger();
  const fake = fakeFetch(
    jsonResponder({
      q3: answerOf('know', 0.9),
      q1: answerOf('mute', 0.98),
      q2: answerOf('decide', 0.95),
    }),
  );
  const classifier = createClassifier({}, { fetchImpl: fake.fetchImpl, logger });
  const out = await classifier.classify(MAILS);

  assert.equal(out.ok, true);
  assert.deepEqual(
    out.results.map((one) => [one.id, one.tier]),
    [
      [58, 'mute'],
      [59, 'decide'],
      [60, 'know'],
    ],
    'id 58 必须拿到 q1 的 mute，不能被返回顺序带偏',
  );
  assert.equal(fake.calls.length, 1, '一次请求判三封');
  assert.deepEqual(Object.keys(fake.calls[0].body.questions), ['q1', 'q2', 'q3']);
  assert.equal(fake.calls[0].url, `${CLASSIFIER_DEFAULTS.baseUrl}/v1/systemone`);
  assert.equal(fake.calls[0].body.model, CLASSIFIER_DEFAULTS.model);
});

test('超时：整批没有结论（tier:null），reason=timeout，warn 带 ms', async () => {
  const logger = fakeLogger();
  const fake = fakeFetch(async () => {
    const error = new Error('The operation was aborted due to timeout');
    error.name = 'TimeoutError';
    throw error;
  });
  const classifier = createClassifier({}, { fetchImpl: fake.fetchImpl, logger });
  const out = await classifier.classify(MAILS);

  assert.equal(out.ok, false);
  assert.equal(out.reason, 'timeout');
  assert.equal(out.results.length, 3);
  for (const one of out.results) assert.equal(one.tier, null);
  assert.equal(logger.count('reason=timeout'), 1);
  assert.equal(logger.count('ms='), 1);
});

test('低置信度的 mute 不吃掉：settleTier 降成 know，够门槛的才留 mute', () => {
  assert.deepEqual(settleTier('mute', 0.98, 0.9), { tier: 'mute', fallback: false, downgraded: false });
  assert.deepEqual(settleTier('mute', 0.677, 0.9), { tier: 'know', fallback: false, downgraded: true });
  assert.deepEqual(settleTier('know', 0.5, 0.9), { tier: 'know', fallback: false, downgraded: false });
  assert.deepEqual(settleTier('decide', 0.4, 0.9), { tier: 'decide', fallback: false, downgraded: false });
  // 分诊没结论（null / 坏值）→ know 推，别吞信
  assert.deepEqual(settleTier(null, 0, 0.9), { tier: 'know', fallback: true, downgraded: false });
  assert.deepEqual(settleTier('weird', 1, 0.9), { tier: 'know', fallback: true, downgraded: false });
  assert.equal(settleTier('mute', Number.NaN, 0.9).tier, 'know', 'NaN 置信度不能算够格');
});

test('解析失败：坏 JSON → bad_json，整批没有结论', async () => {
  const logger = fakeLogger();
  const fake = fakeFetch(async () => ({
    status: 200,
    json: async () => {
      throw new SyntaxError('Unexpected token <');
    },
  }));
  const classifier = createClassifier({}, { fetchImpl: fake.fetchImpl, logger });
  const out = await classifier.classify(MAILS);

  assert.equal(out.ok, false);
  assert.equal(out.reason, 'bad_json');
  assert.ok(out.results.every((one) => one.tier === null));
});

test('解析失败：单题 choice 不在候选 / 概率键不齐，只坏那一题', async () => {
  const logger = fakeLogger();
  const broken = { choice: 'spam', confidence: 0.9, probabilities: { spam: 0.9, know: 0.05, decide: 0.05 } };
  const shapeBad = { choice: 'know', confidence: 0.9, probabilities: { know: 0.9, decide: 0.1 } };
  const fake = fakeFetch(jsonResponder({ q1: broken, q2: shapeBad, q3: answerOf('decide', 0.93) }));
  const classifier = createClassifier({}, { fetchImpl: fake.fetchImpl, logger });
  const out = await classifier.classify(MAILS);

  assert.equal(out.ok, false);
  assert.equal(out.reason, 'partial');
  assert.equal(out.results[0].tier, null);
  assert.equal(out.results[0].reason, 'choice_not_candidate');
  assert.equal(out.results[1].tier, null);
  assert.equal(out.results[1].reason, 'prob_keys');
  assert.equal(out.results[2].tier, 'decide', '坏一题不能连坐另外两题');
});

test('非 2xx 与 fetch 自己抛错：都不外抛，返回结构化失败', async () => {
  const logger = fakeLogger();
  const http = createClassifier({}, { fetchImpl: fakeFetch(async () => ({ status: 502 })).fetchImpl, logger });
  const outHttp = await http.classify([MAILS[0]]);
  assert.equal(outHttp.ok, false);
  assert.equal(outHttp.reason, 'http_502');

  const boom = createClassifier(
    {},
    {
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:3425');
      },
      logger,
    },
  );
  const outBoom = await boom.classify([MAILS[0]]);
  assert.equal(outBoom.ok, false);
  assert.equal(outBoom.reason, 'network');
});

test('开关关掉 / mode 不是 decision：一次请求都不发', async () => {
  const fake = fakeFetch(jsonResponder({}));
  const off = createClassifier({ enabled: false }, { fetchImpl: fake.fetchImpl });
  assert.equal(off.enabled, false);
  const out = await off.classify(MAILS);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'disabled');

  const other = createClassifier({ mode: 'llm' }, { fetchImpl: fake.fetchImpl });
  assert.equal(other.enabled, false);
  assert.equal(fake.calls.length, 0, '关着就一个请求都不发');
});

test('prompt：发件人 + 主题 + 正文截到 800 字，候选就是三档', () => {
  const long = '啊'.repeat(2000);
  const question = buildQuestion({ from: '网易 <safe@service.netease.com>', subject: '账号安全通知', text: long });

  assert.equal(question.type, 'choice');
  const lines = question.instructions.split('\n');
  assert.match(lines[1], /^判断基准日：\d{4}-\d{2}-\d{2}$/, '第二行是当天基准日，YYYY-MM-DD，别写死');
  assert.equal(question.instructions.split('安全')[0].includes('发件人：网易 <safe@service.netease.com>'), true);
  assert.match(question.instructions, /主题：账号安全通知/);
  assert.equal((question.instructions.match(/啊/g) ?? []).length, BODY_CHARS, '正文只送前 800 字');
  assert.deepEqual(Object.keys(question.criteria).sort(), [...TIERS].sort());
  assert.equal(question.criteria.decide, CRITERIA.decide);
});

test('配置归一化：缺省全填、字符串 false 不误开、越界夹边界', () => {
  assert.deepEqual(classifierCfgOf(undefined), { ...CLASSIFIER_DEFAULTS });
  assert.equal(classifierCfgOf({}).enabled, true, '默认开');
  assert.equal(classifierCfgOf({ enabled: 'false' }).enabled, false, '只认严格 true');
  assert.equal(classifierCfgOf({ enabled: true }).enabled, true);

  const clamped = classifierCfgOf({ timeoutMs: 5, minConfidence: 9, maxPerWake: 999, baseUrl: 'http://127.0.0.1:3425/' });
  assert.equal(clamped.timeoutMs, 200, '超时下限 200ms');
  assert.equal(clamped.minConfidence, 1);
  assert.equal(clamped.maxPerWake, 20);
  assert.equal(clamped.baseUrl, 'http://127.0.0.1:3425', '尾斜杠要去掉，不能拼出 //v1/systemone');
});

test('批量上限：最多判 maxPerWake 封，多的一封都不发出去', async () => {
  const fake = fakeFetch(jsonResponder({ q1: answerOf('mute', 0.99), q2: answerOf('mute', 0.99) }));
  const classifier = createClassifier({ maxPerWake: 2 }, { fetchImpl: fake.fetchImpl });
  const out = await classifier.classify(MAILS);

  assert.equal(out.results.length, 2);
  assert.deepEqual(Object.keys(fake.calls[0].body.questions), ['q1', 'q2']);
});

test('空输入：不发请求，直接 ok', async () => {
  const fake = fakeFetch(jsonResponder({}));
  const classifier = createClassifier({}, { fetchImpl: fake.fetchImpl });
  const out = await classifier.classify([]);
  assert.equal(out.ok, true);
  assert.deepEqual(out.results, []);
  assert.equal(fake.calls.length, 0);
});
