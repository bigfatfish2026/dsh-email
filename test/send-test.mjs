import { readSecret, sendMail, appendSent } from '../lib/mail.js';
const cfg = {
  user: 'bigfatfish2026@163.com', passFile: '~/email_163.txt',
  imapHost: 'imap.163.com', imapPort: 993, imapSecure: true,
  smtpHost: 'smtp.163.com', smtpPort: 465, smtpSecure: true, fromName: '鱼鱼',
};
const pass = readSecret(cfg.passFile);
const to = process.argv[2] ?? 'cerallin@163.com';
const subject = process.argv[3] ?? '鱼鱼的第一封测试信';
const text = process.argv[4] ?? '这是 dsh-email 插件的冒烟测试，收到就说明 SMTP 打通了。\n\n—— 住在树莓派里的鱼鱼';
const r = await sendMail({ cfg, pass, to, subject, text });
console.log('sent', r);
try {
  await appendSent({ cfg, pass, folder: '已发送', to, subject, text, messageId: r.messageId });
  console.log('appended to 已发送');
} catch (e) { console.log('append failed:', e.message); }
