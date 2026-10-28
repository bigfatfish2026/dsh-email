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

export const name = 'dsh-email';
export const inject = ['tools'];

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
  storePath: z.string().default('~/fatfish/mail/email.db'),
  downloadDir: z.string().default('~/fatfish/mail/attachments'),
  folders: z.array(z.string()).default(['INBOX']),
  initialLimit: z.number().step(1).min(1).max(500).default(30),
  pollMinutes: z.number().step(1).min(0).max(1440).default(0),
  notifyCommand: z.string().default(''),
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
  storePath: '~/fatfish/mail/email.db',
  downloadDir: '~/fatfish/mail/attachments',
  folders: ['INBOX'],
  initialLimit: 30,
  pollMinutes: 0,
  notifyCommand: '',
};

const textOut = (schema) => ({
  schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true }, ...schema } },
  render: (_args, value) => [{ type: 'text', text: value.text }],
});

function listLine(m) {
  return `${iso(m.date_ts)}｜${m.from_name || m.from_addr}｜${String(m.subject || '(无主题)').slice(0, 60)}${m.has_attach ? ' 📎' : ''}｜id ${m.id}`;
}

function bodyText(m) {
  const text = String(m.body_text || '');
  return text.length > 8000 ? `${text.slice(0, 8000)}\n…（后面还有 ${text.length - 8000} 字，要看全文用 email_raw 之类的手段再说）` : text;
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...config };
  const logger = ctx.logger ?? console;
  const store = new MailStore(cfg.storePath);
  let lastSync = null;

  const pass = () => readSecret(cfg.passFile);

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
    });
    lastSync = Date.now();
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
        return { ...r, text: `${r.folder} 同步完：新进 ${r.added} 封（扫了 ${r.scanned} 封，最新 uid ${r.lastUid}）` };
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
        });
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
        lines.push(`上次同步：${lastSync ? iso(lastSync) : '这次启动后还没同步过'}`);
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
        });
        let saved = '';
        if (args.saveSent !== false) {
          try {
            if (await sentExists({ cfg, pass: p, messageId: r.messageId })) {
              saved = '，服务器已自己留底（不再重复塞一份）';
            } else {
              await appendSent({ cfg, pass: p, folder: '已发送', to: args.to, subject: args.subject, text: args.text, messageId: r.messageId });
              saved = '，已存进「已发送」';
            }
          } catch {
            saved = '（「已发送」没存上，不影响已发出）';
          }
        }
        return { messageId: r.messageId, text: `发出去了 → ${r.accepted}${saved}` };
      },
    }),
  );

  // 可选：定时同步 + 有新信就调外部命令（默认关）
  if (Number(cfg.pollMinutes) > 0) {
    ctx.effect(() => {
      const handle = setInterval(async () => {
        try {
          const before = store.stats().total;
          const r = await doSync();
          if (r.added > 0 && cfg.notifyCommand) {
            const rows = store.search({ limit: Math.min(r.added, 3) });
            const brief = rows.map((m) => `${m.from_name || m.from_addr}：${String(m.subject).slice(0, 40)}`).join('；');
            const { execFile } = await import('node:child_process');
            execFile(cfg.notifyCommand, [`新邮件 ${r.added} 封｜${brief}`], () => {});
          }
          if (r.added === 0 && before === 0) logger.debug?.('dsh-email: 首次同步没有拉到邮件');
        } catch (error) {
          logger.warn?.(`dsh-email 定时同步失败：${String(error?.message ?? error)}`);
        }
      }, Math.max(1, Number(cfg.pollMinutes)) * 60_000);
      handle.unref?.();
      return () => clearInterval(handle);
    }, 'dsh-email: poll');
  }

  logger.info?.(`dsh-email ready: ${cfg.user || '未配账号'} @ ${cfg.imapHost}:${cfg.imapPort}｜库 ${cfg.storePath}`);
}
