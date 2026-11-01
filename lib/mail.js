/**
 * dsh-email — 邮件核心逻辑（不碰 ctx，纯函数 + 一个 Mailbox 类，方便单独测）
 *
 * 设计取舍：
 *   · 只做「查、读、收附件、发、回」，不做删除/移动这种破坏性操作；
 *   · 同步进本地 SQLite（node:sqlite），正文全存，搜索走 LIKE —— 中文按子串匹配才对，
 *     FTS5 的 trigram 分词对两个汉字的查询直接查不到，unicode61 又把整串中文当一个词；
 *   · 首轮只拉最近 initialLimit 封，之后按 UID 增量，避免第一次就把 163 的坑全踩一遍。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';

/* ────────────────────────────── 小工具 ────────────────────────────── */

export function readSecret(passFile, envName = 'EMAIL_PASS') {
  const fromEnv = process.env[envName];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const candidates = [
    passFile,
    path.join(process.env.HOME || '', '.dsh', 'credentials', 'email.env'),
  ];
  for (const file of candidates) {
    if (!file) continue;
    let txt = '';
    try {
      txt = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // 新格式：KEY=VALUE
    const m = new RegExp(`^\\s*${envName}\\s*=\\s*(.+)$`, 'm').exec(txt);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    // 老格式：整份文件就是授权码
    const plain = txt.trim();
    if (plain && !plain.includes('=')) return plain;
  }
  return '';
}

const stripHtml = (html) =>
  String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const addrList = (list) =>
  (Array.isArray(list) ? list : list?.value ?? [])
    .map((a) => (a.address ? (a.name ? `${a.name} <${a.address}>` : a.address) : ''))
    .filter(Boolean)
    .join(', ');

const CN_TIME = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
// 一律按北京时间显示，别让人对着 UTC 猜
const iso = (d) => (d ? CN_TIME.format(new Date(d)).replace(/\//g, '-') : '—');

/* ────────────────────────────── 存储 ────────────────────────────── */

export class MailStore {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        msgid TEXT,
        thread TEXT,
        from_addr TEXT,
        from_name TEXT,
        to_addrs TEXT,
        subject TEXT,
        date_ts INTEGER,
        snippet TEXT,
        body_text TEXT,
        size INTEGER,
        has_attach INTEGER DEFAULT 0,
        seen INTEGER DEFAULT 0,
        UNIQUE(folder, uid)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread);
      CREATE TABLE IF NOT EXISTS attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        idx INTEGER,
        filename TEXT,
        mime TEXT,
        size INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_attach_msg ON attachments(message_id);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
  }

  meta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row?.value;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
  }

  lastUid(folder) {
    return Number(this.meta(`uid:${folder}`) ?? 0);
  }

  has(folder, uid) {
    return Boolean(this.db.prepare('SELECT 1 FROM messages WHERE folder=? AND uid=?').get(folder, uid));
  }

  /** 存一封已解析的邮件；返回 true 表示是新存进来的 */
  put(msg) {
    const existing = this.db.prepare('SELECT id FROM messages WHERE folder=? AND uid=?').get(msg.folder, msg.uid);
    if (existing) return false;
    const info = this.db
      .prepare(
        `INSERT INTO messages(folder,uid,msgid,thread,from_addr,from_name,to_addrs,subject,date_ts,snippet,body_text,size,has_attach,seen)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        msg.folder,
        msg.uid,
        msg.msgid ?? '',
        msg.thread ?? '',
        msg.from_addr ?? '',
        msg.from_name ?? '',
        msg.to_addrs ?? '',
        msg.subject ?? '(无主题)',
        msg.date_ts ?? Date.now(),
        msg.snippet ?? '',
        msg.body_text ?? '',
        msg.size ?? 0,
        msg.has_attach ? 1 : 0,
        msg.seen ? 1 : 0,
      );
    const id = Number(info.lastInsertRowid);
    const addAttach = this.db.prepare('INSERT INTO attachments(message_id,idx,filename,mime,size) VALUES(?,?,?,?,?)');
    for (const a of msg.attachments ?? []) addAttach.run(id, a.idx ?? 0, a.filename ?? '', a.mime ?? '', a.size ?? 0);
    return true;
  }

  /** 更新标记（已读等） */
  markSeen(id, seen = 1) {
    this.db.prepare('UPDATE messages SET seen=? WHERE id=?').run(seen ? 1 : 0, id);
  }

  get(id) {
    return this.db.prepare('SELECT * FROM messages WHERE id=?').get(id);
  }

  attachments(id) {
    return this.db.prepare('SELECT * FROM attachments WHERE message_id=? ORDER BY idx').all(id);
  }

  search({ query, folder, limit = 10, since, before }) {
    const where = [];
    const args = [];
    if (folder) {
      where.push('folder = ?');
      args.push(folder);
    }
    if (since) {
      where.push('date_ts >= ?');
      args.push(since);
    }
    if (before) {
      where.push('date_ts < ?');
      args.push(before);
    }
    if (query) {
      where.push('(subject LIKE ? OR body_text LIKE ? OR from_addr LIKE ? OR from_name LIKE ? OR to_addrs LIKE ?)');
      const q = `%${query}%`;
      args.push(q, q, q, q, q);
    }
    const sql = `SELECT id,folder,from_name,from_addr,subject,date_ts,snippet,has_attach,seen
                 FROM messages ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY date_ts DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.max(1, Math.min(50, Number(limit) || 10)));
  }

  thread(key, limit = 20) {
    return this.db
      .prepare(
        `SELECT id,folder,from_name,from_addr,subject,date_ts,snippet FROM messages
         WHERE thread = ? OR msgid = ? ORDER BY date_ts ASC LIMIT ?`,
      )
      .all(key, key, Math.max(1, Math.min(50, Number(limit) || 20)));
  }

  lastId() {
    return Number(this.db.prepare('SELECT coalesce(max(id),0) m FROM messages').get().m);
  }

  /** id 大于 afterId 的行（按到达顺序），用来判断这一轮新进来了什么 */
  rowsAfter(afterId, limit = 20) {
    return this.db
      .prepare(
        `SELECT id,folder,from_name,from_addr,subject,date_ts,snippet FROM messages
         WHERE id > ? ORDER BY id ASC LIMIT ?`,
      )
      .all(Number(afterId) || 0, Math.max(1, Math.min(50, Number(limit) || 20)));
  }

  stats() {
    const total = this.db.prepare('SELECT count(*) c FROM messages').get().c;
    const byFolder = this.db.prepare('SELECT folder, count(*) c, max(date_ts) last FROM messages GROUP BY folder').all();
    const attach = this.db.prepare('SELECT count(*) c FROM attachments').get().c;
    return { total, attach, byFolder };
  }
}

/* ────────────────────────────── IMAP / SMTP ────────────────────────────── */

export function makeImapClient(cfg, pass) {
  return new ImapFlow({
    host: cfg.imapHost,
    port: Number(cfg.imapPort),
    secure: cfg.imapSecure !== false,
    auth: { user: cfg.user, pass },
    clientInfo: { name: 'dsh-email', version: '0.1.0', vendor: 'fatfish' },
    logger: false,
    emitLogs: false,
    // 163 的连接偶尔会慢，给足时间
    socketTimeout: 60_000,
    greetingTimeout: 20_000,
  });
}

function headOf(source) {
  const text = source.toString('utf8');
  const cut = text.indexOf('\r\n\r\n');
  return cut > 0 ? text.slice(0, cut) : text.slice(0, 2000);
}

/** 把 imapflow 的 fetchOne 结果解析成可以入库的形状 */
export async function parseFetched(folder, m) {
  const raw = Buffer.isBuffer(m.source) ? m.source : Buffer.from(m.source ?? '');
  let parsed;
  try {
    // 不让 mailparser 自己生成 html，但保留 html→text 的转换：
    // 有些通知类邮件（GitHub 那种）纯 text part 是空的，全靠 html
    parsed = await simpleParser(raw, { skipTextToHtml: true });
  } catch {
    parsed = {};
  }
  const envelope = m.envelope ?? {};
  const from = envelope.from?.[0] ?? parsed.from?.value?.[0] ?? {};
  const subject = envelope.subject ?? parsed.subject ?? '(无主题)';
  const text =
    (parsed.text && parsed.text.trim()) ||
    (parsed.html ? stripHtml(parsed.html) : '') ||
    '(这封没有可读正文，可能只有附件或纯 HTML 结构)';

  const refs = String(parsed.references ?? '')
    .split(/\s+/)
    .filter(Boolean);
  const msgid = parsed.messageId ?? envelope.messageId ?? '';
  const thread = refs[0] ?? parsed.inReplyTo ?? msgid ?? '';
  const attachments = (parsed.attachments ?? []).map((a, idx) => ({
    idx,
    filename: a.filename ?? `attachment-${idx + 1}`,
    mime: a.contentType ?? '',
    size: a.size ?? a.content?.length ?? 0,
  }));
  return {
    folder,
    uid: Number(m.uid),
    msgid: String(msgid),
    thread: String(thread),
    from_addr: String(from?.address ?? ''),
    from_name: String(from?.name ?? ''),
    to_addrs: addrList(envelope.to ?? parsed.to),
    subject: String(subject ?? '(无主题)'),
    date_ts: new Date(m.internalDate ?? parsed.date ?? Date.now()).getTime(),
    snippet: oneLine(text).slice(0, 180),
    body_text: text,
    size: Number(m.size ?? raw.length),
    has_attach: Boolean(attachments.length || /multipart/i.test(headOf(raw))),
    seen: Boolean(m.flags?.has?.('\\Seen')),
    attachments,
  };
}

/**
 * 增量同步一个文件夹。
 * @returns {Promise<{folder:string, added:number, scanned:number, lastUid:number}>}
 */
export async function syncFolder({ store, cfg, pass, folder, limit }) {
  const client = makeImapClient(cfg, pass);
  await client.connect();
  let added = 0;
  let scanned = 0;
  let lastUid = store.lastUid(folder);
  const lock = await client.getMailboxLock(folder);
  try {
    const since = lastUid;
    let uids;
    if (since > 0) {
      uids = await client.search({ uid: `${since + 1}:*` }, { uid: true });
    } else {
      const all = await client.search({ all: true }, { uid: true });
      uids = all.slice(-Math.max(1, limit));
    }
    uids = uids.filter((u) => Number.isInteger(u) && u > since);
    uids.sort((a, b) => a - b);
    for (const uid of uids) {
      if (store.has(folder, uid)) {
        lastUid = Math.max(lastUid, uid);
        continue;
      }
      scanned += 1;
      let one;
      try {
        one = await client.fetchOne(uid, { uid: true, envelope: true, flags: true, size: true, internalDate: true, source: true }, { uid: true });
      } catch {
        continue;
      }
      if (!one) continue;
      const rec = await parseFetched(folder, one);
      if (store.put(rec)) added += 1;
      lastUid = Math.max(lastUid, uid);
    }
  } finally {
    lock.release();
    try {
      await client.logout();
    } catch {
      /* 已经断了 */
    }
  }
  if (lastUid > 0) store.setMeta(`uid:${folder}`, lastUid);
  return { folder, added, scanned, lastUid };
}

/** 取某封的原始 MIME 并找出附件 */
export async function fetchAttachment({ cfg, pass, folder, uid, index }) {
  const client = makeImapClient(cfg, pass);
  await client.connect();
  const lock = await client.getMailboxLock(folder);
  try {
    const one = await client.fetchOne(uid, { uid: true, source: true }, { uid: true });
    if (!one?.source) throw new Error(`服务器上没有这封邮件（${folder} uid ${uid}）`);
    const parsed = await simpleParser(Buffer.from(one.source));
    const list = parsed.attachments ?? [];
    const att = list[Number(index) ?? 0];
    if (!att) throw new Error(`这封邮件只有 ${list.length} 个附件，没有第 ${Number(index) + 1} 个`);
    return { filename: att.filename ?? 'attachment.bin', mime: att.contentType ?? '', content: att.content };
  } finally {
    lock.release();
    try {
      await client.logout();
    } catch {
      /* ignore */
    }
  }
}

export function makeTransport(cfg, pass) {
  return nodemailer.createTransport({
    host: cfg.smtpHost,
    port: Number(cfg.smtpPort),
    secure: cfg.smtpSecure !== false,
    auth: { user: cfg.user, pass },
    connectionTimeout: 30_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
  });
}

/** 发信；inReplyTo 传原始 Message-ID 就会挂上线程 */
export async function sendMail({ cfg, pass, to, subject, text, html, inReplyTo, references, cc, attachments }) {
  const transport = makeTransport(cfg, pass);
  const headers = {};
  if (inReplyTo) {
    headers['In-Reply-To'] = inReplyTo;
    headers.References = references ?? inReplyTo;
  }
  const info = await transport.sendMail({
    from: `${cfg.fromName ?? '鱼鱼'} <${cfg.user}>`,
    to,
    cc,
    subject,
    text,
    html,
    headers,
    attachments,
  });
  const accept = Array.isArray(info.accepted) ? info.accepted.join(', ') : String(info.accepted ?? to);
  return { messageId: info.messageId, accepted: accept, response: String(info.response ?? '') };
}

/** 服务器是不是已经自己留底了（163 会自动存一份到「已发送」，别再塞第二份） */
export async function sentExists({ cfg, pass, messageId }) {
  if (!messageId) return false;
  const client = makeImapClient(cfg, pass);
  await client.connect();
  const lock = await client.getMailboxLock('已发送');
  try {
    const uids = await client.search({ header: { 'Message-ID': messageId } }, { uid: true });
    return Array.isArray(uids) && uids.length > 0;
  } catch {
    return false;
  } finally {
    lock.release();
    try {
      await client.logout();
    } catch {
      /* ignore */
    }
  }
}

/** 把发出去的信塞进「已发送」——只在服务器没自己留底时才用 */

export async function appendSent({ cfg, pass, folder, to, subject, text, messageId }) {
  const client = makeImapClient(cfg, pass);
  await client.connect();
  try {
    const raw = [
      `From: ${cfg.fromName ?? '鱼鱼'} <${cfg.user}>`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: ${messageId ?? `<${Date.now()}@fatfish>`}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      text,
    ].join('\r\n');
    await client.append(folder, Buffer.from(raw, 'utf8'), ['\\Seen']);
    return true;
  } finally {
    try {
      await client.logout();
    } catch {
      /* ignore */
    }
  }
}

export { iso, oneLine, stripHtml };
