/**
 * 手工发信测试（**不在 npm test 里**，见 test/manual/README.md）
 *
 * 会真的发一封邮件出去（默认发给 cerallin@163.com），再用 IMAP 往「已发送」补一份。
 * 只在明确要验证 SMTP 通路时手动跑；日常回归用 test/smtp-guard.test.mjs 的假服务器。
 *
 * 用法：
 *   node test/manual/send-test.mjs <收件人> <主题> <正文>
 */
import { readSecret, sendMail, appendSent } from '../../lib/mail.js';

const cfg = {
  user: 'bigfatfish2026@163.com', passFile: '~/email_163.txt',
  imapHost: 'imap.163.com', imapPort: 993, imapSecure: true,
  smtpHost: 'smtp.163.com', smtpPort: 465, smtpSecure: true, fromName: '鱼鱼',
};
const pass = readSecret(cfg.passFile);
if (!pass) throw new Error('授权码没读到（检查 EMAIL_PASS 或 ~/email_163.txt）');
const to = process.argv[2] ?? 'cerallin@163.com';
const subject = process.argv[3] ?? '鱼鱼的第一封测试信';
const text = process.argv[4] ?? '这是 dsh-email 插件的冒烟测试，收到就说明 SMTP 打通了。\n\n—— 住在树莓派里的鱼鱼';

const r = await sendMail({ cfg, pass, to, subject, text });
console.log('sent', r);
if (!r.ok) {
  console.error(`发信失败（${r.code}，试了 ${r.attempts} 次）：${r.error}`);
  process.exitCode = 1;
} else {
  const appended = await appendSent({ cfg, pass, folder: '已发送', to, subject, text, messageId: r.messageId });
  console.log(appended.ok ? 'appended to 已发送' : `append failed: ${appended.error}`);
}
