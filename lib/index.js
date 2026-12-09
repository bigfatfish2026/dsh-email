/**
 * dsh-email — 邮箱插件（IMAP 收/读/搜 + SMTP 发/回）
 *
 * 为什么不直接用 foxmail/网页：鱼鱼要在对话里查邮件、把某封拎出来看、顺手回一封，
 * 而不是切窗口。所以这里只做「查、读、收附件、发」，不做删除和移动。
 *
 * 认证：授权码走 passFile（默认 ~/email_163.txt）或环境变量 EMAIL_PASS，
 * 绝不写进 cordis.patch.yml，也绝不进 git。
 */
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  MailStore,
  readSecret,
  syncFolder,
  fetchAttachment,
  sendMail,
  appendSent,
  sentExists,
  iso,
} from './mail.js';
import { attachServiceWatch, createPollDriver } from './poll-driver.js';
import { recordRound, syncHealthLine } from './sync-health.js';
import { runNotifyCommand } from './notify.js';
import { BODY_CHARS, CLASSIFIER_DEFAULTS, createClassifier, settleTier } from './classify.js';

export const name = 'dsh-email';
export const inject = ['agents', 'tools', 'timer'];

export const Config = z.object({
  enabled: z.boolean().default(true),
  user: z.string().default(''),
  passFile: z.string().default(path.join(os.homedir(), 'email_163.txt')),
  imapHost: z.string().default('imap.163.com'),
  imapPort: z.number().step(1).min(1).default(993),
  imapSecure: z.boolean().default(true),
  smtpHost: z.string().default('smtp.163.com'),
  smtpPort: z.number().step(1).min(1).default(465),
  smtpSecure: z.boolean().default(true),
  fromName: z.string().default('鱼鱼'),
  storePath: z.string().default(path.join(os.homedir(), 'fatfish', 'mail', 'email.db')),
  downloadDir: z.string().default(path.join(os.homedir(), 'fatfish', 'mail', 'attachments')),
  folders: z.array(z.string()).default(['INBOX']),
  initialLimit: z.number().step(1).min(1).max(500).default(30),
  pollMinutes: z.number().step(1).min(0).max(1440).default(0),
  notifyCommand: z.string().default(''),
  // 有新信就自己开一轮处理（不打扰她；够格的才开口）
  autoHandle: z.boolean().default(true),
  wakeKeywords: z.array(z.string()).default(['验证码', '2FA', 'two-factor', '安全', 'security', '账单', '发票', '退款', '支付', '邀请', '合同', '面试', 'deadline', '面试', '认证']),
  wakeSenders: z.array(z.string()).default([]),
  wakeFolders: z.array(z.string()).default(['INBOX']),
  // 粗筛够格的再送一道分诊：只留需要她知道/拿主意的，营销和模板通知不打扰（2026-11-27）
  classifier: z.object({
    enabled: z.boolean().default(CLASSIFIER_DEFAULTS.enabled),
    mode: z.string().default(CLASSIFIER_DEFAULTS.mode),
    baseUrl: z.string().default(CLASSIFIER_DEFAULTS.baseUrl),
    model: z.string().default(CLASSIFIER_DEFAULTS.model),
    timeoutMs: z.number().default(CLASSIFIER_DEFAULTS.timeoutMs),
    minConfidence: z.number().min(0).max(1).default(CLASSIFIER_DEFAULTS.minConfidence),
    maxPerWake: z.number().step(1).min(1).max(20).default(CLASSIFIER_DEFAULTS.maxPerWake),
  }),
  // 不用她管的信：一个字都不输出（默认），而不是回一句「看了，没事」烦她
  quietWhenUnneeded: z.boolean().default(true),
  sessionId: z.string().default(''),
  qqPrefsPath: z.string().default(path.join(os.homedir(), '.dsh-qqbot', 'model-prefs.json')),
  statePath: z.string().default(path.join(os.homedir(), 'fatfish', 'mail', 'email-handled.state.json')),
  ownerOpenId: z.string().default('64532D871A10E466D163FD001524AD83'),
});

const DEFAULTS = {
  enabled: true,
  user: '',
  passFile: path.join(os.homedir(), 'email_163.txt'),
  imapHost: 'imap.163.com',
  imapPort: 993,
  imapSecure: true,
  smtpHost: 'smtp.163.com',
  smtpPort: 465,
  smtpSecure: true,
  fromName: '鱼鱼',
  storePath: path.join(os.homedir(), 'fatfish', 'mail', 'email.db'),
  downloadDir: path.join(os.homedir(), 'fatfish', 'mail', 'attachments'),
  folders: ['INBOX'],
  initialLimit: 30,
  pollMinutes: 0,
  notifyCommand: '',
  autoHandle: true,
  wakeKeywords: ['验证码', '2FA', 'two-factor', '安全', 'security', '账单', '发票', '退款', '支付', '邀请', '合同', '面试', 'deadline', '认证'],
  wakeSenders: [],
  wakeFolders: ['INBOX'],
  classifier: { ...CLASSIFIER_DEFAULTS },
  quietWhenUnneeded: true,
  sessionId: '',
  qqPrefsPath: path.join(os.homedir(), '.dsh-qqbot', 'model-prefs.json'),
  statePath: path.join(os.homedir(), 'fatfish', 'mail', 'email-handled.state.json'),
  ownerOpenId: '64532D871A10E466D163FD001524AD83',
};

/* ── 和 qqbot 的 deriveSessionId 对齐：没轮换过的会话 id = sha256(sessionKey) 前 32 位 ── */
function derivedSessionId(key) {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/* ── qqbot 的偏好：只走 `qqbot/prefs` 接口 ─────────────────────────────
 * 路径、格式、并发写语义都归 qqbot 管，这里不再自己 readFileSync 那个文件。
 * 出口不在（没装 qqbot、或 qqbot 还在扫码未绑定）时打一次 warning，退回读文件。
 */
const PREFS_SERVICE = 'qqbot/prefs';

/** 从 ctx 上摸出口：ctx.get 是 cordis 的 reflect.get，服务没注册就返回 undefined。 */
function probePrefsService(ctx) {
  if (!ctx) return undefined;
  let raw;
  try {
    raw = ctx.get?.(PREFS_SERVICE);
  } catch {
    raw = undefined;
  }
  if (raw === undefined || raw === null) {
    // 宿主包了别的代理时再退一步：直接读属性
    try {
      raw = ctx[PREFS_SERVICE];
    } catch {
      raw = undefined;
    }
  }
  return raw && typeof raw.payload === 'function' ? raw : undefined;
}

/** 回退路径：直接读 qqbot 的偏好文件。待 qqbot/prefs 全覆盖后删除。 */
function fallbackReadPrefs(prefsPath) {
  try {
    return JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * 取偏好快照的函数：优先 service，缺失或抛错就回退读文件。
 * service 缺失只 warning 一次，别每次重算都刷日志。
 */
function makePrefsReader(ctx, prefsPath, logger) {
  let warned = false;
  return function readPrefs() {
    const service = probePrefsService(ctx);
    if (service) {
      try {
        const payload = service.payload();
        if (payload && typeof payload === 'object') return payload;
      } catch (error) {
        if (!warned) {
          warned = true;
          logger.warn?.(`dsh-email: qqbot/prefs.payload() 读失败，回退读文件：${String(error?.message ?? error)}`);
        }
      }
    } else if (!warned) {
      warned = true;
      logger.warn?.(`dsh-email: 没有 qqbot/prefs 服务，回退直接读 ${prefsPath}`);
    }
    return fallbackReadPrefs(prefsPath);
  };
}

/** 会话 → 群聊/私聊（读 qqbot 的偏好快照，认不出就是 undefined） */
function makeScopeResolver(readPrefs) {
  let cache = { at: 0, map: new Map() };
  return function scopeOf(sessionId) {
    if (!sessionId) return undefined;
    if (Date.now() - cache.at > 60_000) {
      const map = new Map();
      try {
        const data = readPrefs();
        const keys = new Set([
          ...Object.keys(data.sessionIds ?? {}),
          ...Object.keys(data.overrides ?? {}),
          ...Object.keys(data.presets ?? {}),
        ]);
        for (const key of keys) {
          const scope = String(key).split(':')[2];
          if (scope !== 'c2c' && scope !== 'group') continue;
          const rotated = data.sessionIds?.[key];
          if (rotated) map.set(String(rotated), scope);
          map.set(derivedSessionId(key), scope);
        }
      } catch {
        /* 读不到就当不知道 */
      }
      cache = { at: Date.now(), map };
    }
    return cache.map.get(sessionId);
  };
}

const textOut = (schema) => ({
  schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true }, ...schema } },
  render: (_args, value) => [{ type: 'text', text: value.text }],
});

function listLine(m) {
  // 未读前缀只认库里明确记的 0：thread()/rowsAfter() 的 SELECT 不带 seen，
  // undefined 不能当未读，否则老线程和轮询那几行会全挂上点。
  const unread = Number(m.seen) === 0 ? '● ' : '';
  return `${unread}${iso(m.date_ts)}｜${m.from_name || m.from_addr}｜${String(m.subject || '(无主题)').slice(0, 60)}${m.has_attach ? ' 📎' : ''}｜id ${m.id}`;
}

function bodyText(m) {
  const text = String(m.body_text || '');
  return text.length > 8000 ? `${text.slice(0, 8000)}\n…（后面还有 ${text.length - 8000} 字，要看全文用 email_raw 之类的手段再说）` : text;
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...config };
  // fs / IMAP 库都不认波浪号，配置里的 ~ 在这里展开一次。
  for (const key of ['passFile', 'storePath', 'downloadDir', 'statePath', 'qqPrefsPath']) {
    if (typeof cfg[key] === 'string') cfg[key] = cfg[key].replace(/^~(?=$|\/)/, os.homedir());
  }
  const logger = ctx.logger ?? console;
  const store = new MailStore(cfg.storePath);
  let lastSync = null;
  /*
   * 分诊器：配置整段归一化（patch 是整键替换，config.classifier 可能只写了一半键，
   * 这里兜默认，别让半份配置把 baseUrl/model 冲成空）。
   */
  const classifier = createClassifier(config?.classifier ?? cfg.classifier, { logger });
  cfg.classifier = classifier.cfg;

  const pass = () => readSecret(cfg.passFile);
  const readPrefs = makePrefsReader(ctx, cfg.qqPrefsPath, logger);
  const scopeOf = makeScopeResolver(readPrefs);
  const stateFile = cfg.statePath;
  const state = (() => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      return {};
    }
  })();
  const saveState = () => {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch {
      /* 存不下不影响收信 */
    }
  };

  /**
   * 待处理入队：按 id 原值去重（沿用原来的 Set 语义，不转 String——pending 里存的是
   * 数字 id），只留最近 20 条，然后落盘。email_poll_now 和定时那一拍共用这一份。
   * 空批次直接返回：不碰 state.pending，也不白写一次状态文件。
   */
  function queuePending(worth) {
    if (!worth?.length) return;
    const queued = new Set([...(state.pending ?? []), ...worth.map((m) => m.id)]);
    state.pending = [...queued].slice(-20);
    saveState();
  }

  /**
   * 目标会话：只认私聊。配置写死的优先，否则用监听学到的那一个。
   * 学法和 speak-up-qq 一样：session/event 要 global，消息在 event.data.message。
   */
  /**
   * 她的私聊会话 id。事件监听在别的 fork 里不一定收得到，所以主路走 qqbot 的偏好文件：
   * sessionKey 形如 qqbot:<appId>:c2c:<她的 openid>，值就是当前会话 id（/new 之后也在这儿）。
   */
  function resolveC2cSession() {
    try {
      const data = readPrefs();
      const keys = Object.keys(data.sessionIds ?? {}).filter((k) => String(k).split(':')[2] === 'c2c');
      const own = keys.filter((k) => cfg.ownerOpenId && String(k).endsWith(`:${cfg.ownerOpenId}`));
      const pick = own[0] ?? (keys.length === 1 ? keys[0] : keys[keys.length - 1]);
      return pick ? String(data.sessionIds[pick]) : '';
    } catch {
      return '';
    }
  }

  function targetSession() {
    return String(cfg.sessionId || state.targetSession || resolveC2cSession() || '').trim();
  }

  function findAgent(id) {
    if (!id) return undefined;
    const candidates = [id, id.startsWith('session-') ? id.slice(8) : `session-${id}`];
    for (const one of candidates) {
      try {
        const agent = ctx.agents.get(one);
        if (agent !== undefined) return agent;
      } catch {
        /* 查不动就当没有 */
      }
    }
    return undefined;
  }

  if (cfg.autoHandle) {
    ctx.on(
      'session/event',
      (session, event) => {
        try {
          if (!event || event.type !== 'user/message') return;
          const message = event.data?.message ?? event.message ?? {};
          if ((message.source ?? {}).kind !== 'user') return;
          const id = session?.id ?? session?.header?.id;
          if (!id || id === state.targetSession) return;
          if (scopeOf(id) !== 'c2c') return; // 群里的会话不拿来收信汇报
          state.targetSession = id;
          saveState();
          logger.debug?.(`dsh-email: 目标会话 ${String(id).slice(-8)}`);
        } catch {
          /* 形状不对就算了 */
        }
      },
      { global: true },
    );
  }

  /**
   * 粗筛：这封信命中哪条规则（发件人子串 / 关键词子串），没命中返回 ''。
   * 返回值直接进提醒文案，主人一眼看得出为什么被叫醒。
   */
  function wakeReason(m) {
    const kws = (cfg.wakeKeywords || []).map((k) => String(k).toLowerCase()).filter(Boolean);
    const senders = (cfg.wakeSenders || []).map((k) => String(k).toLowerCase()).filter(Boolean);
    const folders = (cfg.wakeFolders || ['INBOX']).map(String);
    if (folders.length && !folders.includes(String(m.folder))) return '';
    const hay = `${m.subject ?? ''} ${m.snippet ?? ''}`.toLowerCase();
    const who = `${m.from_addr ?? ''} ${m.from_name ?? ''}`.toLowerCase();
    const bySender = senders.find((k) => who.includes(k));
    if (bySender) return `发件人 ${bySender}`;
    const byKeyword = kws.find((k) => hay.includes(k));
    if (byKeyword) return `关键词「${byKeyword}」`;
    return '';
  }

  /** 这一批新信里，粗筛够格自己处理的有哪些 */
  function pickWorthwhile(rows) {
    return rows.filter((m) => wakeReason(m) !== '');
  }

  /** 送进分诊的正文：snippet 够 800 字就直接用，不够才回库取 body_text（rowsAfter 不带正文） */
  function digestText(m) {
    const snippet = String(m.snippet ?? '');
    if (snippet.length >= BODY_CHARS) return snippet.slice(0, BODY_CHARS);
    try {
      const full = store.get(m.id);
      return String(full?.body_text || snippet).slice(0, BODY_CHARS);
    } catch {
      return snippet;
    }
  }

  /** 某封信的分诊档位；没判过（或已被静音清掉）按 know，宁可多推一句也不吞信 */
  function tierOf(id) {
    const tier = (state.tiers ?? {})[String(id)];
    return tier === 'decide' ? 'decide' : tier === 'mute' ? 'mute' : 'know';
  }

  /**
   * 记档位：state.tiers 是跨拍要用的（pending 可能攒到下一拍才叫醒），限 50 条。
   * 只留最近 50 个 id，老的删掉——pending 本身也只留 20 条，超出的没意义。
   */
  function rememberTiers(entries) {
    const map = { ...(state.tiers ?? {}) };
    for (const entry of entries) map[String(entry.id)] = String(entry.tier);
    const keys = Object.keys(map);
    if (keys.length > 50) {
      for (const key of keys.slice(0, keys.length - 50)) delete map[key];
    }
    state.tiers = map;
  }

  /**
   * 静音的 id 落账，并从 pending 里剔掉。
   * 不落账会两头出错：pending 永不清空 → 每拍重新取出来重判；或者被 :658 重新叫醒一次。
   */
  function rememberMuted(ids) {
    if (!ids.length) return;
    // 统一按字符串存/比：pending 里是数字 id，state 落盘后键也变字符串，两边形状得对得上
    const keys = ids.map((id) => String(id));
    const set = new Set([...(state.mutedIds ?? []).map(String), ...keys]);
    state.mutedIds = [...set].slice(-50);
    state.pending = (state.pending ?? []).filter((id) => !set.has(String(id)));
    for (const key of keys) delete state.tiers?.[key];
  }

  /**
   * 这一批新信怎么处理：先按 wakeKeywords/wakeSenders 粗筛，够格的再送分诊。
   * 返回 {keep, muted}：keep 是要叫醒的（含 knowledge/decide 与所有没拿到结论的），muted 是被判营销静音的 id。
   *
   * 失败回落：分诊没拿到结论（超时/网络/坏 JSON/单题校验不过）一律按 know 推，宁推不漏。
   * 低置信度的 mute 也不吃掉，降成 know——0.6 的「这是营销」不够格让一封信消失。
   */
  async function triage(rows) {
    const rough = pickWorthwhile(rows);
    const muted = [];
    if (!rough.length) return { keep: [], muted };
    if (!classifier.enabled) {
      // 分诊关掉：命中的全按旧行为叫醒。档位不记——tierOf 缺省就是 know。
      return { keep: rough, muted };
    }

    const limit = Math.max(1, Number(classifier.cfg.maxPerWake) || 5);
    const batch = rough.slice(0, limit);
    // 超出一批上限的按 know 推：这一拍没来得及判，不代表不重要
    const overflow = rough.slice(limit);

    let verdict;
    try {
      verdict = await classifier.classify(
        batch.map((m) => ({
          id: m.id,
          from: m.from_name || m.from_addr,
          subject: m.subject,
          text: digestText(m),
        })),
      );
    } catch (error) {
      // classify 内部不抛，这里再兜一层：分诊器自己坏了也不能让这一拍挂掉
      verdict = { ok: false, reason: `threw:${String(error?.message ?? error)}`, ms: 0, results: [] };
    }

    const byId = new Map((verdict?.results ?? []).map((one) => [String(one.id), one]));
    const keep = [];
    const entries = [];
    const { minConfidence } = classifier.cfg;

    for (const mail of batch) {
      const one = byId.get(String(mail.id));
      const confidence = Number(one?.confidence ?? 0);
      const settled = settleTier(one?.tier ?? null, confidence, minConfidence);
      const tier = settled.tier;
      if (settled.fallback) {
        logger.warn?.(
          `dsh-email: 分诊没结论 id=${mail.id} reason=${one?.reason ?? verdict?.reason ?? 'unknown'} ms=${verdict?.ms ?? 0}，按 know 推`,
        );
      } else if (settled.downgraded) {
        logger.debug?.(
          `dsh-email: 分诊降级 id=${mail.id} mute(conf=${confidence.toFixed(3)}<${minConfidence})→know`,
        );
      }
      logger.info?.(
        `dsh-email: 分诊 id=${mail.id} tier=${tier} conf=${confidence.toFixed(3)} ms=${verdict?.ms ?? 0}`,
      );
      entries.push({ id: mail.id, tier });
      if (tier === 'mute') {
        muted.push(mail.id);
        continue;
      }
      keep.push(mail);
    }

    for (const mail of overflow) {
      entries.push({ id: mail.id, tier: 'know' });
      keep.push(mail);
    }

    if (muted.length) logger.info?.(`dsh-email: 分诊静音 ${muted.length} 封（${muted.join(', ')}）`);
    rememberTiers(entries);
    rememberMuted(muted);
    saveState();
    return { keep, muted };
  }

  /** 让鱼鱼自己开一轮处理邮件；忙或没会话就攒着，下一轮再说 */
  let wakeNote = '';
  async function wakeForMail(rows) {
    if (!rows.length) return false;
    const id = targetSession();
    if (!id) {
      wakeNote = '没拿到她的私聊会话 id';
      return false;
    }
    const agent = findAgent(id);
    if (!agent) {
      wakeNote = `会话 ${id.slice(-8)} 找不到活着的 agent`;
      return false;
    }
    // 只躲「真的在跑」的几种状态；其它状态一律试着叫，别自己把门关死
    const busy = new Set(['running', 'streaming', 'thinking', 'tool', 'tool-call', 'cancelling']);
    if (agent.status !== undefined && busy.has(String(agent.status))) {
      wakeNote = `会话 ${id.slice(-8)} 正忙（${agent.status}），下一轮再说`;
      return false;
    }
    /*
     * 每行按分诊档位写：know 给「谁 + 主题 + 为什么值得看」，decide 再多标一句要她定什么。
     * 档位从 state.tiers 取（pending 会跨拍攒着，档位得跟着走）。
     */
    const shaped = rows.slice(0, 5).map((m) => {
      const tier = tierOf(m.id);
      const why = wakeReason(m);
      const tail =
        tier === 'decide' ? '要她拿主意' : why ? `值得看：${why}` : '值得看一眼';
      return { id: m.id, who: m.from_name || m.from_addr, subject: String(m.subject ?? '').slice(0, 50), tail };
    });
    const list = shaped.map((one) => `id ${one.id}｜${one.who}｜${one.subject}｜${one.tail}`).join('\n');
    const anyDecide = shaped.some((one) => one.tail === '要她拿主意');
    const prompt = [
      '（这是后台提醒，不是你主人发来的消息。）',
      anyDecide
        ? `邮箱里有 ${rows.length} 封信要她知道或拿主意：`
        : `邮箱里有 ${rows.length} 封信需要她知道：`,
      list,
      '自己用 email_read 看看，该回的用 email_send 回（回信带上 inReplyTo 才能挂在原线程上）。',
      anyDecide ? '标了「要她拿主意」的，说清要她定什么事、有哪几个选择，一句话给结论。' : '',
      cfg.quietWhenUnneeded === false
        ? '处理完在这里用一两句说结果就行，别复述整封信、别列清单。'
        : [
            '处理完别复述整封信、别列清单。',
            '只有确实需要她本人知道、或需要她拿主意的事，才用一两句说一声。',
            '不需要她管的，一个字都不要输出，直接结束——你说出来的每句话都会原样弹到她手机上。',
          ].join(''),
    ]
      .filter(Boolean)
      .join('\n');
    try {
      await agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'dsh-email' },
      });
      state.pending = [];
      state.lastWakeAt = Date.now();
      saveState();
      return true;
    } catch (error) {
      wakeNote = `唤醒失败：${String(error?.message ?? error)}`;
      logger.warn?.(`dsh-email: ${wakeNote}`);
      return false;
    }
  }

  function needPass() {
    const p = pass();
    if (!p) throw new Error(`没读到邮箱授权码：${cfg.passFile} 不存在或是空的，也可以设 EMAIL_PASS`);
    return p;
  }

  function needUser() {
    if (!cfg.user) throw new Error('还没配邮箱账号（cordis.patch.yml 里的 user）');
    return cfg.user;
  }

  async function doSync(folder) {
    needUser();
    const result = await syncFolder({
      store,
      cfg,
      pass: needPass(),
      folder: folder || cfg.folders[0] || 'INBOX',
      limit: cfg.initialLimit,
      logger,
    });
    // 只认成功：失败也刷 lastSync 的话，email_sync_stats 的「上次同步」会报假时间
    if (result.ok) lastSync = Date.now();
    // syncFolder 不抛：失败时 result.ok=false，error 里是原因
    return result;
  }

  ctx.tools.register(
    defineTool({
      name: 'email_sync',
      description:
        'Pull new mail from the mailbox into the local index (IMAP, incremental by UID). Call once at the start of a mail task; it is cheap when nothing is new.',
      parameters: {
        folder: { type: 'string', description: 'Mailbox folder, default INBOX. 中文文件夹名也可以（如 已发送）' },
      },
      output: textOut({
        added: { type: 'number', required: true },
        scanned: { type: 'number', required: true },
        folder: { type: 'string', required: true },
        lastUid: { type: 'number', required: true },
      }),
      async execute(args) {
        const r = await doSync(args.folder);
        if (!r.ok) {
          throw new Error(
            `${r.folder} 同步没成：${r.error}（连接问题已由 IMAP 守卫接住并记日志，下一拍会自动重试）`,
          );
        }
        return {
          // 显式挑字段：output schema 是 additionalProperties:false，别把 ok/error 带进去
          added: r.added,
          scanned: r.scanned,
          folder: r.folder,
          lastUid: r.lastUid,
          text: `${r.folder} 同步完：新进 ${r.added} 封（扫了 ${r.scanned} 封，最新 uid ${r.lastUid}）`,
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_search',
      description:
        'Search the local mail index by substring (subject/body/from/to, Chinese works). Optional folder and date window. Returns compact rows with ids for email_read.',
      parameters: {
        query: { type: 'string', description: 'Substring to look for; empty means "just list newest"' },
        limit: { type: 'number', description: 'How many rows (default 10, max 50)' },
        folder: { type: 'string', description: 'Limit to one folder' },
        since: { type: 'string', description: 'Only mail on/after this date, YYYY-MM-DD' },
        before: { type: 'string', description: 'Only mail before this date, YYYY-MM-DD' },
      },
      output: textOut({ count: { type: 'number', required: true } }),
      async execute(args) {
        const since = args.since ? new Date(`${args.since}T00:00:00+08:00`).getTime() : undefined;
        const before = args.before ? new Date(`${args.before}T00:00:00+08:00`).getTime() : undefined;
        const rows = store.search({ query: args.query ?? '', folder: args.folder, limit: args.limit, since, before });
        const text = rows.length ? rows.map(listLine).join('\n') : '没搜到。要不要先 email_sync 一下？';
        return { count: rows.length, text };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_recent',
      description: 'Newest mail in the local index from the last N hours (default 24).',
      parameters: { hours: { type: 'number', description: 'Look-back window in hours (default 24)' }, limit: { type: 'number' } },
      output: textOut({ count: { type: 'number', required: true } }),
      async execute(args) {
        const hours = Number(args.hours) > 0 ? Number(args.hours) : 24;
        const rows = store.search({ since: Date.now() - hours * 3600_000, limit: args.limit ?? 10 });
        return { count: rows.length, text: rows.length ? rows.map(listLine).join('\n') : `最近 ${hours} 小时没有新邮件` };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_read',
      description: 'Read one mail in full from the local index (headers + body). Get the id from email_search / email_recent.',
      parameters: { id: { type: 'string', required: true, description: 'Row id from email_search' } },
      output: textOut({ subject: { type: 'string', required: true } }),
      async execute(args) {
        const m = store.get(Number(args.id));
        if (!m) throw new Error(`没有 id=${args.id} 这封（先 email_search 拿 id）`);
        const atts = store.attachments(m.id);
        const lines = [
          `主题：${m.subject}`,
          `发件：${m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr}`,
          `收件：${m.to_addrs}`,
          `时间：${iso(m.date_ts)}｜文件夹：${m.folder}｜id ${m.id}`,
          atts.length ? `附件：${atts.map((a) => `${a.filename || '(无名)'} (${a.mime}, ${a.size}B)`).join('；')}` : '附件：无',
          '',
          bodyText(m),
        ];
        // 读过就算已读：markSeen 是 MailStore 的实例方法（mail.js:165），不用造导出。
        store.markSeen(m.id);
        return { subject: m.subject, text: lines.join('\n') };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_thread',
      description: 'Show one conversation thread in time order (by Message-ID references). Pass a row id and the plugin finds the rest.',
      parameters: { id: { type: 'string', required: true, description: 'Any row id inside that thread' } },
      output: textOut({ count: { type: 'number', required: true } }),
      async execute(args) {
        const m = store.get(Number(args.id));
        if (!m) throw new Error(`没有 id=${args.id} 这封`);
        const key = m.thread || m.msgid;
        const rows = store.thread(key).filter((r) => r.id !== m.id);
        if (!rows.length) return { count: 1, text: '这一封没有别的往来（线程里只有它自己）' };
        return { count: rows.length + 1, text: rows.map(listLine).join('\n') };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_attachment_list',
      description: 'List attachments of one mail, with the index to pass to email_attachment_get.',
      parameters: { id: { type: 'string', required: true } },
      output: textOut({ count: { type: 'number', required: true } }),
      async execute(args) {
        const m = store.get(Number(args.id));
        if (!m) throw new Error(`没有 id=${args.id} 这封`);
        const atts = store.attachments(m.id);
        if (!atts.length) return { count: 0, text: '这封没有附件' };
        return {
          count: atts.length,
          text: atts.map((a) => `[${a.idx}] ${a.filename || '(无名)'}｜${a.mime}｜${a.size}B`).join('\n'),
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_attachment_get',
      description: 'Download one attachment to the local disk (re-fetched from IMAP by UID) and return the saved path.',
      parameters: {
        id: { type: 'string', required: true, description: 'Row id from email_search' },
        index: { type: 'number', description: 'Attachment index from email_attachment_list (0-based, default 0)' },
        dir: { type: 'string', description: 'Where to save; defaults to the configured downloadDir' },
      },
      output: textOut({ path: { type: 'string', required: true } }),
      async execute(args) {
        const m = store.get(Number(args.id));
        if (!m) throw new Error(`没有 id=${args.id} 这封`);
        needUser();
        const got = await fetchAttachment({
          cfg,
          pass: needPass(),
          folder: m.folder,
          uid: m.uid,
          index: args.index ?? 0,
          logger,
        });
        if (!got.ok) throw new Error(`取附件没成：${got.error}`);
        const dir = args.dir || cfg.downloadDir;
        fs.mkdirSync(dir, { recursive: true });
        const safe = String(got.filename).replace(/[/\\]/g, '_');
        const file = path.join(dir, `${m.id}-${safe}`);
        fs.writeFileSync(file, got.content);
        return { path: file, text: `存好了：${file}（${got.mime || '未知类型'}，${got.content.length}B）` };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_sync_stats',
      description: 'Local mail index stats: total messages, attachments, per-folder counts and newest date.',
      parameters: {},
      output: textOut({ total: { type: 'number', required: true } }),
      async execute() {
        const s = store.stats();
        const lines = [`索引里共 ${s.total} 封、${s.attach} 个附件`];
        for (const f of s.byFolder) lines.push(`${f.folder}: ${f.c} 封，最新 ${iso(f.last)}`);
        lines.push(`上次同步：${lastSync ? iso(lastSync) : '这次启动后还没同步过'}｜定时轮询：${cfg.pollMinutes > 0 ? `每 ${cfg.pollMinutes} 分钟（上次 ${state.lastPollAt ? iso(state.lastPollAt) : '还没跑过'}）` : '关'}`);
        lines.push(syncHealthLine(state));
        // 空态也出一行：否则「没攒着」和「没这项信息」在输出里分不开
        const pending = state.pending ?? [];
        if (pending.length) lines.push(`攒着待处理：id ${pending.join(', ')}`);
        else lines.push('攒着待处理：0 封');
        lines.push(`账号：${cfg.user || '（没配）'}｜库：${cfg.storePath}`);
        return { total: s.total, text: lines.join('\n') };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_send',
      description:
        'Send a mail over SMTP (and copy it into 已发送). Pass inReplyTo (a Message-ID) to thread it as a reply.',
      parameters: {
        to: { type: 'string', required: true, description: 'Recipient, comma-separated for several' },
        subject: { type: 'string', required: true },
        text: { type: 'string', required: true, description: 'Plain-text body' },
        inReplyTo: { type: 'string', description: 'Message-ID being replied to (from email_read output)' },
        cc: { type: 'string' },
        saveSent: { type: 'boolean', description: 'Copy into 已发送 (default true)' },
      },
      output: textOut({ messageId: { type: 'string', required: true } }),
      async execute(args) {
        needUser();
        const p = needPass();
        const r = await sendMail({
          cfg,
          pass: p,
          to: args.to,
          subject: args.subject,
          text: args.text,
          inReplyTo: args.inReplyTo,
          cc: args.cc,
          logger,
        });
        // sendMail 不再抛：失败是结构化结果，这里转成工具层能看懂的报错。
        // 走到这儿的 throw 发生在工具 execute 里，由工具层接住，不碰事件循环。
        if (!r.ok) {
          throw new Error(
            `发信没成（${r.code ?? 'ERR'}，试了 ${r.attempts ?? 1} 次）：${r.error}`,
          );
        }
        let saved = '';
        if (args.saveSent !== false) {
          try {
            const exists = await sentExists({ cfg, pass: p, messageId: r.messageId, logger });
            if (exists.ok && exists.value) {
              saved = '，服务器已自己留底（不再重复塞一份）';
            } else {
              const appended = await appendSent({
                cfg,
                pass: p,
                folder: '已发送',
                to: args.to,
                subject: args.subject,
                text: args.text,
                messageId: r.messageId,
                logger,
              });
              saved = appended.ok ? '，已存进「已发送」' : `（「已发送」没存上：${appended.error}，不影响已发出）`;
            }
          } catch (error) {
            saved = `（「已发送」没存上：${String(error?.message ?? error)}，不影响已发出）`;
          }
        }
        return { messageId: r.messageId, text: `发出去了 → ${r.accepted}${saved}` };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'email_poll_now',
      description:
        'Run one background poll cycle right now: sync every configured folder, list what just arrived and which of them would be worth acting on. dryRun=true reports the verdict without waking the agent.',
      parameters: { dryRun: { type: 'boolean', description: 'Report only, do not wake (default true)' } },
      output: textOut({
        added: { type: 'number', required: true },
        matched: { type: 'number', required: true },
        woke: { type: 'boolean', required: true },
      }),
      async execute(args) {
        const dry = args.dryRun !== false;
        const before = store.lastId();
        let added = 0;
        const problems = [];
        for (const folder of cfg.folders) {
          const r = await doSync(folder);
          if (r.ok) added += r.added;
          else problems.push(`${r.folder}：${r.error}`);
        }
        const fresh = store.rowsAfter(before, 20);
        const triaged = cfg.autoHandle ? await triage(fresh) : { keep: [], muted: [] };
        const worth = triaged.keep;
        queuePending(worth);
        const pending = (state.pending ?? []).map((id) => store.get(id)).filter(Boolean);
        let woke = false;
        if (pending.length && !dry) woke = await wakeForMail(pending);
        const lines = [`这一轮新进 ${added} 封`];
        for (const problem of problems) lines.push(`  ${problem}（这一拍没同步成，下一拍再试）`);
        for (const m of fresh) lines.push(`  ${listLine(m)}`);
        lines.push(
          worth.length
            ? `够格要处理：${pending.map((m) => m.id).join(', ')}${woke ? '（已叫醒）' : dry ? `（演练，没叫醒；目标会话 ${(targetSession() || '无').slice(-8)}）` : `（没叫醒：${wakeNote || '未知原因'}）`}`
            : triaged.muted.length
              ? `分诊静音 ${triaged.muted.join(', ')}（营销/通知，不打扰）`
              : '都不够格，静默入库',
        );
        return { added, matched: worth.length, woke, text: lines.join('\n') };
      },
    }),
  );

  // 定时同步（pollMinutes>0 才开）：新信先入库，够格的再叫醒鱼鱼自己处理
  if (Number(cfg.pollMinutes) > 0) {
    // 驱动源交给 dsh-timer 的 `email.poll.tick`；拿不到就退回自己的定时器。
    // 业务那一拍原样搬进 pollOnce，只换「谁把拍子敲下来」。
    async function pollOnce() {
        try {
          state.lastPollAt = Date.now();
          saveState();
          const before = store.lastId();
          // 这一拍通没通要落进状态文件（sync-health），不能只 warn：否则 pending 为空时，
          // 「没来信」和「IMAP 断了」在状态里长得一样。
          const problems = [];
          for (const folder of cfg.folders) {
            // doSync 自己已经不再抛（守卫层兜到底），这里再包一层是为了「一拍里某个
            // 文件夹挂了不影响其它文件夹」；失败只记日志，下一拍照样重试。
            try {
              const r = await doSync(folder);
              if (!r.ok) {
                problems.push(`${folder}：${r.error}`);
                logger.warn?.(`dsh-email: ${folder} 同步失败 ${r.error}`);
              }
            } catch (error) {
              const reason = String(error?.message ?? error);
              problems.push(`${folder}：${reason}`);
              logger.warn?.(`dsh-email: ${folder} 同步失败 ${reason}`);
            }
          }
          // 只要这一拍有文件夹没同步成就算不健康：宁可比实际严一点，也别把断连藏起来。
          recordRound(state, { problems, at: Date.now() });
          saveState();
          const fresh = store.rowsAfter(before, 20);
          const triaged = fresh.length && cfg.autoHandle ? await triage(fresh) : { keep: [], muted: [] };
          const worth = triaged.keep;
          queuePending(worth);
          // ⚠ 待处理要在「这一轮没新信」的时候照样重试，不能跟 fresh 一起 return 掉
          const pending = (state.pending ?? []).map((id) => store.get(id)).filter(Boolean);
          if (pending.length) {
            const ok = await wakeForMail(pending);
            if (!ok) logger.debug?.(`dsh-email: ${pending.length} 封待处理先攒着（${wakeNote}）`);
            else logger.info?.(`dsh-email: 叫醒处理 ${pending.length} 封`);
          } else if (fresh.length) {
            logger.debug?.(
              `dsh-email: 新信 ${fresh.length} 封，分诊后 ${triaged.muted.length} 封静音、其余不够格`,
            );
          }
          if (cfg.notifyCommand && worth.length === 0 && fresh.length) {
            const brief = fresh.map((m) => `${m.from_name || m.from_addr}：${String(m.subject).slice(0, 30)}`).join('；');
            // 外部命令失败不再静默丢掉：runNotifyCommand 内部 warn（command / errno /
            // stderr 前 200 字）并返回 {ok:false,...}，这一拍照常结束。
            const notified = await runNotifyCommand({
              command: cfg.notifyCommand,
              args: [`新邮件 ${fresh.length} 封｜${brief}`],
              logger,
            });
            if (!notified.ok) {
              logger.debug?.(`dsh-email: 新信提醒没发出去（${notified.code}），下一拍再试`);
            }
          }
        } catch (error) {
          const reason = String(error?.message ?? error);
          // 整拍抛错（不是单个文件夹）也要落进状态文件，不然又是「只 warn」
          recordRound(state, { problems: [`整拍异常：${reason}`], at: Date.now() });
          saveState();
          logger.warn?.(`dsh-email 定时同步失败：${reason}`);
        }
    }

    const pollDriver = createPollDriver({
      run: () => pollOnce(),
      events: () => ctx.get?.('events'),
      schedule: () => ctx.get?.('schedule'),
      periodMs: Math.max(1, Number(cfg.pollMinutes)) * 60_000,
      info: (message) => logger.info?.(message),
      warn: (message) => logger.warn?.(message),
    });

    // 自己的定时器由 driver 起（模式是 interval 时），清理照旧挂 ctx.effect：
    // 随插件 fiber 一起 dispose，热重载不会留下野定时器。
    ctx.effect(() => {
      pollDriver.start();
      return () => pollDriver.dispose();
    });

    // schedule 服务一就绪就重挂规则，不用等下一拍轮询。
    // 监听器内部整只包了 try/catch：events 的 emit 不兜错，冒出去会弄挂 timer 的 apply。
    ctx.effect(() => attachServiceWatch(ctx, pollDriver, { warn: (message) => logger.warn?.(message) }));
  }

  logger.info?.(`dsh-email ready: ${cfg.user || '未配账号'} @ ${cfg.imapHost}:${cfg.imapPort}｜库 ${cfg.storePath}`);
}
