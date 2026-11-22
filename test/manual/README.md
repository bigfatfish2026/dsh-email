# test/manual —— 手工脚本（npm test 不跑）

这里放需要**真网络 / 真授权码 / 真发信**的脚本。`npm test` 只匹配 `test/*.test.mjs`，
不会进这个目录；自动回归全部用本地替身（假 client / 假 transporter / 本地 socket 假
SMTP 服务器 / /bin/sh），不联网、不发信、不碰凭据。

| 脚本 | 干什么 | 跑法 |
|---|---|---|
| `smoke.mjs` | 用真账号增量同步最近 15 封、看统计、按关键词搜本地库（只读） | `node test/manual/smoke.mjs`；`node test/manual/smoke.mjs nosync`；`node test/manual/smoke.mjs nosync 账单` |
| `send-test.mjs` | **真的发一封邮件**，再往「已发送」补一份 | `node test/manual/send-test.mjs <收件人> <主题> <正文>` |

前提：

- 授权码在 `EMAIL_PASS` 或 `~/email_163.txt`（只有这两个来源，脚本会报「授权码没读到」）；
- 跑之前确认这是本机、不是 CI；
- `send-test.mjs` 会真的把信发出去，别拿别人的地址试。

自动测试对应关系：

- IMAP 守卫：`test/imap-guard.test.mjs`
- 公共守卫（退避 / 日志去重 / 有界重试）：`test/net-guard.test.mjs`
- SMTP 守卫（含真 nodemailer × 本地假 SMTP 服务器）：`test/smtp-guard.test.mjs`
- 外部通知命令（ENOENT / stderr / 超时）：`test/notify.test.mjs`
- 收信主拍驱动源：`test/poll-driver.test.mjs`
