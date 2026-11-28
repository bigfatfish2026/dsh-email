/**
 * 定时同步的健康记账 —— 「这一拍到底通没通」的唯一落点。
 *
 * 为什么单拎出来：pollOnce 以前只在进拍时刷 lastPollAt、失败只 logger.warn，
 * 于是 pending 为空时，「没来信」和「IMAP 断了」在 statePath 里长得一模一样
 * （11-19 那次 IMAP socket timeout 就是这么藏住的）。这里把结果记成
 * lastOkAt / lastErrorAt / lastError / failStreak 四个键，老键
 * （lastPollAt / pending / lastWakeAt）一个不碰、一个不改意思。
 *
 * 纯函数：只改传进来的 state 对象，不读文件、不看时钟（时间由调用方传入），
 * 所以能直接单测，也不会把插件生命周期拖进来。落盘仍走 index.js 的 saveState。
 */

const CN_TIME = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

/** 状态文件里错误文本最多留这么多字：够看清 socket timeout，又不至于把 json 撑肥。 */
export const MAX_ERROR_CHARS = 200;

/** 健康字段名单：测试和排查都按这份清单对，别各处手抄。 */
export const HEALTH_KEYS = ['lastOkAt', 'lastErrorAt', 'lastError', 'failStreak'];

// 跟 mail.js 的 iso() 同一个格式（北京时间，2026-11-26 08:20），别让人对着 UTC 猜
const when = (ts) => (ts ? CN_TIME.format(new Date(ts)).replace(/\//g, '-') : '—');

function ago(ts, now) {
  if (!ts) return '—';
  const ms = Math.max(0, now - ts);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒前`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟前`;
  if (ms < 172_800_000) return `${Math.round(ms / 3_600_000)} 小时前`;
  return `${Math.round(ms / 86_400_000)} 天前`;
}

/** 错误文本压成一行并截断。IMAP 超时那种多行堆栈留在日志里，状态文件只存结论。 */
function oneLine(error) {
  const text = String(error ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '（没给出错误信息）';
  const chars = [...text];
  return chars.length > MAX_ERROR_CHARS ? `${chars.slice(0, MAX_ERROR_CHARS).join('')}…` : text;
}

/** 连续失败拍数；老状态没有这个键、或是脏值，都当 0。 */
const streakOf = (state) => {
  const n = Number(state?.failStreak);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

const timeOf = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * 一拍全部文件夹都同步成功：刷新最近成功时间，清掉失败痕迹。
 * @param {object} state 状态文件里的对象（原地改）
 * @param {number} [at] 这一拍结束的时间戳
 */
export function markSyncOk(state, at = Date.now()) {
  state.lastOkAt = at;
  state.failStreak = 0;
  delete state.lastError;
  delete state.lastErrorAt;
  return state;
}

/**
 * 这一拍有文件夹没同步成（或整拍抛错）：记失败时间与原因，连续失败计数 +1。
 * lastOkAt 不动 —— 断了多久要看得出来。
 * @param {object} state 状态文件里的对象（原地改）
 * @param {unknown} error 失败原因
 * @param {number} [at] 失败时间戳
 */
export function markSyncFail(state, error, at = Date.now()) {
  state.failStreak = streakOf(state) + 1;
  state.lastErrorAt = at;
  state.lastError = oneLine(error);
  return state;
}

/**
 * 一拍结束后记账：问题列表为空算通，有一条就算不通。
 * 「通不通怎么判」只在这里写一次，pollOnce 只管把每个文件夹的问题攒进来。
 * @param {object} state 状态文件里的对象（原地改）
 * @param {{problems?: string[], at?: number}} [round] 这一拍的问题列表与结束时间
 */
export function recordRound(state, { problems = [], at = Date.now() } = {}) {
  const list = (Array.isArray(problems) ? problems : [problems])
    .map((one) => String(one ?? '').trim())
    .filter(Boolean);
  return list.length ? markSyncFail(state, list.join('；'), at) : markSyncOk(state, at);
}

/**
 * 规范化读法：老状态文件没有这些键也照样读得动。
 * status: 'never'（一次都没跑成过也没失败记录）/ 'ok'（最近一拍通着）/ 'failing'（还在连续失败里）
 */
export function readSyncHealth(state) {
  const failStreak = streakOf(state);
  const lastOkAt = timeOf(state?.lastOkAt);
  const lastErrorAt = timeOf(state?.lastErrorAt);
  const lastError = typeof state?.lastError === 'string' && state.lastError ? state.lastError : null;
  const status = failStreak > 0 ? 'failing' : lastOkAt ? 'ok' : 'never';
  return { status, failStreak, lastOkAt, lastErrorAt, lastError };
}

/**
 * 给 email_sync_stats 这类展示面用的一行中文：pending 为空时也能看出是
 * 「通着只是没信」还是「连不上」。
 */
export function syncHealthLine(state, now = Date.now()) {
  const h = readSyncHealth(state);
  if (h.status === 'never') {
    // 老状态文件里只有 lastPollAt：升级前失败只进日志，所以能看出「拍过」但说不清原因
    const polled = timeOf(state?.lastPollAt);
    return polled
      ? `同步健康：没有成功记录｜上一拍 ${when(polled)}（${ago(polled, now)}），失败原因当时没记下来（老状态文件）`
      : '同步健康：还没跑过（既没有成功也没有失败记录）';
  }
  if (h.status === 'ok') {
    return `同步健康：正常（连得上）｜最近成功 ${when(h.lastOkAt)}（${ago(h.lastOkAt, now)}）`;
  }
  const lastOk = h.lastOkAt ? `上次成功 ${when(h.lastOkAt)}（${ago(h.lastOkAt, now)}）` : '上次成功：这次启动后还没有';
  return [
    `同步健康：同步失败（连不上）｜连续 ${h.failStreak} 拍`,
    `最近失败 ${when(h.lastErrorAt)}（${ago(h.lastErrorAt, now)}）：${h.lastError ?? '（没给出错误信息）'}`,
    lastOk,
  ].join('｜');
}
