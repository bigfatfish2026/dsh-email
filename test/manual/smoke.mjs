/**
 * 手工冒烟（**不在 npm test 里**，见 test/manual/README.md）
 *
 * 会用真实 163 账号、真实授权码和真实网络跑一轮：增量同步最近 15 封 → 统计 → 搜索。
 * 只读，不发信、不改服务器上的邮件。
 *
 * 用法：
 *   node test/manual/smoke.mjs                # 同步 + 列出最近 5 封
 *   node test/manual/smoke.mjs nosync         # 不联网，只看本地库
 *   node test/manual/smoke.mjs nosync 账单    # 在本地库里按关键词搜
 */
import os from 'node:os';
import path from 'node:path';
import { MailStore, readSecret, syncFolder, iso } from '../../lib/mail.js';

const cfg = {
  user: 'bigfatfish2026@163.com',
  passFile: '~/email_163.txt',
  imapHost: 'imap.163.com', imapPort: 993, imapSecure: true,
  smtpHost: 'smtp.163.com', smtpPort: 465, smtpSecure: true,
  fromName: '鱼鱼',
};
const store = new MailStore(path.join(os.homedir(), 'fatfish', 'mail', 'email.db'));

if (process.argv[2] !== 'nosync') {
  const pass = readSecret(cfg.passFile);
  if (!pass) throw new Error('授权码没读到（检查 EMAIL_PASS 或 ~/email_163.txt）');
  const r = await syncFolder({ store, cfg, pass, folder: 'INBOX', limit: 15 });
  console.log('sync', r);
}
console.log('stats', JSON.stringify(store.stats()));
const rows = store.search({ query: process.argv[3] ?? '', limit: 5 });
for (const m of rows) console.log(iso(m.date_ts), '|', m.from_name || m.from_addr, '|', String(m.subject).slice(0, 50), '| id', m.id);
