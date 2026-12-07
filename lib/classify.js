/**
 * dsh-email —— 新信分诊（这封信值不值得现在打扰主人）
 *
 * 为什么要有：2026-11-27 那封「网易邮箱账号安全通知」其实是推广网易邮箱大师的营销信，
 * 正文里「账号安全」「双因素认证」满天飞，`wakeKeywords` 一命一个准，主会话被白叫醒一次。
 * 关键词只看得见字面，看不出这封是不是群发模板，所以让本机 decision 模型再判一道。
 *
 * 走本机 magpie 网关的 System One（`POST /v1/systemone`，模型 gemini-decision-1）：
 * 一道 choice 题，候选就是三档，回 choice + probabilities + confidence。
 * 客户端形状照抄 dsh-ego/lib/gemini-decision.js，但两处不同：
 *
 *   1. 一次请求判这一拍的全部新信：`questions.q1..qN` 每题一封。**返回的键顺序不保证**
 *      （实测回过 q2,q3,q1），所以一律按题号取，不按数组顺序对。
 *   2. 单题坏了只坏那一题（`tier: null` + reason），整批网络层失败才整批失败。
 *      调用方拿到 null 就按旧行为推——宁推不漏。
 *
 * 边界（和 gemini-decision.js 一致）：一次调用只发一次、不重试；超时用
 * AbortSignal.timeout；不读任何 key（网关在本机 127.0.0.1）；**任何情况下都不往外抛**，
 * 失败一律变成 `{ok:false, reason, ms}` 让调用方决定。
 */

/** 三档，顺序无关，但键集合就是这三档（校验时要求完全相等）。 */
export const TIERS = ['mute', 'know', 'decide'];

/** 送进 prompt 的正文上限（字）。跟任务书对齐：正文前 800 字。 */
export const BODY_CHARS = 800;

/** Σp 与 confidence 的容差（桥回 0.99999997 / 1.0000000001 都见过） */
const SUM_TOLERANCE = 1e-6;

/** 只取年月日的北京时间，跟 mail.js 的 iso() 同一套格式（2026-12-07）。 */
const CN_DAY = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
});

/** 分诊的「今天」：不给基准日，模型没法判「12 月 31 日截止」是不是已经过了。 */
const today = () => CN_DAY.format(new Date()).replace(/\//g, '-');

/** 默认值只在这里写一份；插件 DEFAULTS 里那份是给 cordis 配置用的副本。 */
export const CLASSIFIER_DEFAULTS = {
  enabled: true,
  mode: 'decision',
  baseUrl: 'http://127.0.0.1:3425',
  model: 'gemini-decision-1',
  timeoutMs: 2500,
  minConfidence: 0.9,
  maxPerWake: 5,
};

/** 候选 → 说明。System One 只认这几档，choice 必须落在这里面。 */
export const CRITERIA = {
  mute: '营销/通知类：广告促销、模板通知、订阅推送、平台公告、社交动态，主人不必现在就知道',
  know: '需要主人知道一下但不用她做决定：账单扣费、发货物流、账号变动、日程确认、结果通知',
  decide: '需要主人拿主意或回一句话：面试邀约、合同、退款、邀请、要约、需要回复的提问',
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 配置归一化。enabled 缺省为 true（默认开），但只认严格 true——yml 里写成字符串不许误开。
 * 数值越界按硬边界夹，baseUrl 去掉尾部斜杠。
 */
export function classifierCfgOf(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const baseUrl = String(src.baseUrl ?? '').trim().replace(/\/+$/, '');
  const model = String(src.model ?? '').trim();
  const mode = String(src.mode ?? '').trim();
  return {
    enabled: src.enabled === undefined ? CLASSIFIER_DEFAULTS.enabled : src.enabled === true,
    mode: mode || CLASSIFIER_DEFAULTS.mode,
    baseUrl: baseUrl || CLASSIFIER_DEFAULTS.baseUrl,
    model: model || CLASSIFIER_DEFAULTS.model,
    timeoutMs: Math.max(200, Math.floor(finiteOr(src.timeoutMs, CLASSIFIER_DEFAULTS.timeoutMs))),
    minConfidence: Math.min(1, Math.max(0, finiteOr(src.minConfidence, CLASSIFIER_DEFAULTS.minConfidence))),
    maxPerWake: Math.min(20, Math.max(1, Math.floor(finiteOr(src.maxPerWake, CLASSIFIER_DEFAULTS.maxPerWake)))),
  };
}

/**
 * 一封邮件 → 一道 choice 题。
 *
 * 只送三样：发件人、主题、正文前 800 字。正文压成一行——模板信的换行会吃掉一大半 token，
 * 压完还看得出是不是群发。
 *
 * @param {{subject?: string, from?: string, text?: string}} mail
 * @param {number} [bodyChars]
 * @returns {{type: 'choice', instructions: string, criteria: Record<string, string>}}
 */
export function buildQuestion(mail, bodyChars = BODY_CHARS) {
  const src = isPlainObject(mail) ? mail : {};
  const from = String(src.from ?? '').trim() || '(未知发件人)';
  const subject = String(src.subject ?? '').trim() || '(无主题)';
  const limit = Math.max(0, Math.floor(finiteOr(bodyChars, BODY_CHARS)));
  const body = String(src.text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const instructions = [
    '判断这封邮件现在该不该打扰主人。主人很忙，营销和模板通知不需要她知道。',
    `判断基准日：${today()}`,
    `发件人：${from}`,
    `主题：${subject}`,
    `正文前 ${limit} 字：${body || '(空)'}`,
  ].join('\n');
  return { type: 'choice', instructions, criteria: { ...CRITERIA } };
}

/**
 * 六项校验的精简版（choice 所在档、概率键集合、概率范围与和、置信度一致性）。
 * @returns {string|null} 失败原因，通过返回 null
 */
function checkAnswer(answer) {
  if (!isPlainObject(answer)) return 'shape';
  const choice = answer.choice;
  if (typeof choice !== 'string' || !TIERS.includes(choice)) return 'choice_not_candidate';

  const probabilities = answer.probabilities;
  if (!isPlainObject(probabilities)) return 'shape';
  const keys = Object.keys(probabilities);
  if (keys.length !== TIERS.length) return 'prob_keys';
  if (TIERS.some((tier) => !keys.includes(tier))) return 'prob_keys';

  let sum = 0;
  for (const tier of TIERS) {
    const p = probabilities[tier];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return 'prob_range';
    sum += p;
  }
  if (Math.abs(sum - 1) > SUM_TOLERANCE) return 'prob_sum';

  const confidence = answer.confidence;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return 'bad_confidence';
  }
  if (Math.abs(confidence - probabilities[choice]) > SUM_TOLERANCE) return 'bad_confidence';
  return null;
}

/** 网络层的失败分类：超时与其它网络错分开记。 */
function errorReason(error) {
  const name = String(error?.name ?? '');
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network';
}

/**
 * 分诊结论 → 最终档位。策略集中在这一处，调用方只用结果。
 *
 *   · 没结论（tier 为 null / 不认识）→ know：分诊失败按旧行为推，别吞信；
 *   · mute 但置信度不够 → know：0.6 的「这是营销」不够格让一封信消失；
 *   · 其余原样。
 *
 * @param {string|null|undefined} tier
 * @param {number} confidence
 * @param {number} minConfidence
 * @returns {{tier: 'mute'|'know'|'decide', fallback: boolean, downgraded: boolean}}
 */
export function settleTier(tier, confidence, minConfidence) {
  const conf = Number(confidence);
  const floor = Number(minConfidence);
  if (tier !== 'mute' && tier !== 'know' && tier !== 'decide') {
    return { tier: 'know', fallback: true, downgraded: false };
  }
  if (tier === 'mute' && (!(conf >= floor))) {
    return { tier: 'know', fallback: false, downgraded: true };
  }
  return { tier, fallback: false, downgraded: false };
}

function failureOf(list, reason, ms) {
  return {
    ok: false,
    reason,
    ms,
    results: list.map((mail) => ({ id: mail?.id, tier: null, confidence: 0, reason, ms })),
  };
}

/**
 * 建一个分诊器。无状态，apply 里建一次就够。
 *
 * @param {object} [raw] 配置（缺字段由 classifierCfgOf 兜）
 * @param {{fetchImpl?: Function, logger?: object}} [options] 测试注入假 fetch
 * @returns {{enabled: boolean, cfg: object, classify: (mails: object[]) => Promise<object>}}
 */
export function createClassifier(raw, options = {}) {
  const cfg = classifierCfgOf(raw);
  const logger = options.logger;
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const enabled = cfg.enabled && cfg.mode === 'decision';

  /**
   * 判这一拍的新信。
   *
   * @param {Array<{id: number|string, subject?: string, from?: string, text?: string}>} mails
   * @returns {Promise<{ok: boolean, reason?: string, ms: number,
   *   results: Array<{id: any, tier: string|null, confidence: number, reason: string|null, ms: number}>}>}
   *   tier 为 null 表示这封没拿到结论（调用方按旧行为推）。
   */
  async function classify(mails = []) {
    const startedAt = Date.now();
    const list = Array.isArray(mails) ? mails.filter(isPlainObject).slice(0, cfg.maxPerWake) : [];
    if (!list.length) return { ok: true, results: [], ms: 0 };
    if (!enabled) return failureOf(list, 'disabled', 0);
    if (typeof doFetch !== 'function') return failureOf(list, 'no_fetch', 0);

    const questions = {};
    list.forEach((mail, index) => {
      questions[`q${index + 1}`] = buildQuestion(mail);
    });

    let resp;
    try {
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(cfg.timeoutMs)
          : undefined;
      resp = await doFetch(`${cfg.baseUrl}/v1/systemone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: cfg.model,
          state: '邮件分诊：判断这封邮件现在该不该打扰主人',
          questions,
        }),
        signal,
      });
    } catch (error) {
      const reason = errorReason(error);
      const ms = Date.now() - startedAt;
      logger?.warn?.(`dsh-email: 分诊请求失败 reason=${reason} ms=${ms}`);
      return failureOf(list, reason, ms);
    }

    // ① HTTP 2xx：桥把上游的 400/429/5xx 原样透传，非 2xx 一律当「这次不算数」
    const status = Number(resp?.status);
    if (!(status >= 200 && status < 300)) {
      const reason = `http_${Number.isFinite(status) ? status : 'ERR'}`;
      const ms = Date.now() - startedAt;
      logger?.warn?.(`dsh-email: 分诊请求失败 reason=${reason} ms=${ms}`);
      return failureOf(list, reason, ms);
    }

    // ② body 形状：JSON 对象 + answers 对象
    let body;
    try {
      body = await resp.json();
    } catch {
      const ms = Date.now() - startedAt;
      logger?.warn?.(`dsh-email: 分诊请求失败 reason=bad_json ms=${ms}`);
      return failureOf(list, 'bad_json', ms);
    }
    if (!isPlainObject(body) || !isPlainObject(body.answers)) {
      const ms = Date.now() - startedAt;
      logger?.warn?.(`dsh-email: 分诊请求失败 reason=shape ms=${ms}`);
      return failureOf(list, 'shape', ms);
    }

    const ms = Date.now() - startedAt;
    // ③-⑥ 按题号取（返回顺序不保证），单题坏只坏那一题
    const results = list.map((mail, index) => {
      const answer = body.answers[`q${index + 1}`];
      const reason = checkAnswer(answer);
      if (reason) return { id: mail.id, tier: null, confidence: 0, reason, ms };
      return { id: mail.id, tier: answer.choice, confidence: answer.confidence, reason: null, ms };
    });
    const bad = results.filter((one) => one.tier === null).length;
    return { ok: bad === 0, reason: bad === 0 ? undefined : 'partial', ms, results };
  }

  return { enabled, cfg, classify };
}
