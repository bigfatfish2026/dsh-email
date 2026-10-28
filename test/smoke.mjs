// 手工冒烟：同步最近 15 封 → 搜索 → 发一封测试信给自己
import { MailStore, readSecret, syncFolder, sendMail, iso } from '../lib/mail.js';

const cfg = {
  user: 'bigfatfish2026@163.com',
  passFile: '~/email_163.txt',
  imapHost: 'imap.163.com', imapPort: 993, imapSecure: true,
  smtpHost: 'smtp.163.com', smtpPort: 465, smtpSecure: true,
  fromName: '鱼鱼',
};
const pass = readSecret(cfg.passFile);
if (!pass) throw new Error('授权码没读到');
const store = new MailStore('~/fatfish/mail/email.db');

if (process.argv[2] !== 'nosync') {
  const r = await syncFolder({ store, cfg, pass, folder: 'INBOX', limit: 15 });
  console.log('sync', r);
}
console.log('stats', JSON.stringify(store.stats()));
const rows = store.search({ query: process.argv[3] ?? '', limit: 5 });
for (const m of rows) console.log(iso(m.date_ts), '|', m.from_name || m.from_addr, '|', String(m.subject).slice(0, 50), '| id', m.id);
