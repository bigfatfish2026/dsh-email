# dsh-email

给 DSH 用的邮箱插件：IMAP 收信、读信、搜信、拿附件，SMTP 发信和回信。仿 `@puwenhui/dsh-email` 的思路，但砍掉网页半边，只留对话里用得上的东西。

作者自己的用法：她在 QQ 里说「看看今天有没有人给我发信」「这封写了什么」「回一句」，鱼鱼动工具，不切窗口。

## 工具

| 工具 | 干什么 |
|---|---|
| `email_sync(folder?)` | 拉新邮件进本地索引（按 UID 增量，没新信时几乎不花时间） |
| `email_search(query, limit?, folder?, since?, before?)` | 全文搜（主题/正文/收发件人，中文按子串匹配），返回带 id 的短行 |
| `email_recent(hours?, limit?)` | 最近 N 小时（默认 24） |
| `email_read(id)` | 读一封的头部 + 正文，id 来自 search/recent |
| `email_thread(id)` | 同一线程的往来（按 References / In-Reply-To 归并） |
| `email_attachment_list(id)` / `email_attachment_get(id, index?, dir?)` | 列附件 / 存到本地磁盘（按 UID 回服务器取） |
| `email_sync_stats()` | 索引规模、每文件夹最新一封、上次同步时间 |
| `email_send(to, subject, text, inReplyTo?, cc?, saveSent?)` | 发信；带 `inReplyTo` 就是回信，顺手存一份到「已发送」 |

## 配置（cordis.patch.yml）

| 键 | 说明 |
|---|---|
| `user` | 邮箱账号（163 要写全 `xxx@163.com`） |
| `passFile` | 授权码文件路径，默认 `~/email_163.txt`；也可用环境变量 `EMAIL_PASS` 覆盖 |
| `imapHost` / `imapPort` / `imapSecure` | 默认 `imap.163.com:993` SSL |
| `smtpHost` / `smtpPort` / `smtpSecure` | 默认 `smtp.163.com:465` SSL（25 端口被运营商封得多） |
| `fromName` | 发信落款名字 |
| `storePath` | SQLite 库路径，默认 `~/fatfish/mail/email.db` |
| `downloadDir` | 附件落盘目录 |
| `folders` | 同步哪些文件夹，默认 `['INBOX']` |
| `initialLimit` | 首次同步最多拉最近多少封（默认 30），之后按 UID 增量 |
| `pollMinutes` | >0 就定时同步（分钟）；0 = 只在被调用时同步 |
| `notifyCommand` | 定时同步发现新信时调用的外部命令，话术当第一个参数（`~/fatfish/notify.sh` 就是 QQ 推送）；失败会 warn（含 errno、stderr 前 200 字），不再静默 |
| `classifier` | 粗筛够格后再问一道分诊（见下「新信分诊」）：`enabled`（默认 `true`）、`mode`（默认 `decision`）、`baseUrl`（默认 `http://127.0.0.1:3425`）、`model`（默认 `gemini-decision-1`）、`timeoutMs`（默认 2500）、`minConfidence`（默认 0.9）、`maxPerWake`（每次最多判几封，默认 5） |

## 网络守卫层（lib/）

插件自己的错误不许掀宿主，也不许静默消失。三处守卫分工如下：

| 文件 | 管什么 |
|---|---|
| `lib/net-guard.js` | 公共层：指数退避 `backoffMs`、有界重试 `withRetry`、给任意 EventEmitter 挂 `error`/`close` 的 `attachErrorListeners`（首错 warn、同连接后续 debug）、真时钟/小工具 |
| `lib/imap-guard.js` | IMAP：client 一造出来就挂监听；connect 首发 + 最多 3 次重连（1s/2s/4s，封顶 8s）；连接后收到 `error` 就丢连接、按退避排重连，**到 3 次就停**，不无限刷 |
| `lib/smtp-guard.js` | SMTP：transporter 一造出来就挂监听；send/verify 首发 + 最多 2 次重试（1s/2s，封顶 4s）。**只重试连接/握手阶段的错误**（`err.command` 为 `CONN`/`EHLO` 或连接类 errno）；已进 `MAIL`/`RCPT`/`DATA` 阶段、鉴权失败、5xx 一律不重试 —— 避免「其实发出去了又发一份」 |
| `lib/notify.js` | 外部 `notifyCommand`：失败 warn 带 command、errno/code、stderr 前 200 字，返回 `{ok:false,...}`；默认 15s 超时 |

连接池上限写在 `lib/mail.js` 的 `makeTransport()`：`pool: true`、`maxConnections: 1`、
`maxMessages: 50`，`connectionTimeout` 30s / `greetingTimeout` 20s / `socketTimeout` 60s。
上限写死的意思是一条连接发到 50 封就回收，掉线时也不会同时刷出一堆重连。

失败语义（都返回结构化结果，**不抛到事件循环**）：

- `sendMail()` → `{ok:false, error, code, attempts, stage, retryable?}`；成功 `{ok:true, messageId, accepted, response}`
- `syncFolder()` / `fetchAttachment()` / `sentExists()` / `appendSent()` → `{ok:false, error}`
- `runNotifyCommand()` → `{ok:false, error, code, errno, command, stderr, signal?}`

日志口径：首次失败 `warn` 一条（带 errno/code），同一连接后续错误降 `debug`；到重试上限
再 `warn` 一条「已到上限」，然后等下一拍，不后台死循环重连。不发真实邮件的自动测试都在
`test/*.test.mjs`；需要真账号/真发信的脚本在 `test/manual/`（跑法见那里的 README，`npm test`
不会跑）。

## 自动处理（autoHandle）

`pollMinutes > 0` 就定时同步——代码默认 `0`（不轮询），得在配置里打开；本仓 `cordis.patch.yml` 现配 10 分钟。新信先静默入库；只有命中 `wakeKeywords`（主题/摘要子串）或 `wakeSenders`（发件人子串）的那些，才会进下一步；这些里再经一道模型分诊（见下节「新信分诊」），只留真要她知道或拿主意的，其余当营销静音。分诊关掉时退回旧行为：命中的全叫醒。

- **不会逐封打扰**：没命中的信连提都不提，只在库里躺着等 `email_search`。
- **不用管的信不出声**：`quietWhenUnneeded: true`（默认）时，被叫醒读完发现不用她管的信，鱼鱼一个字都不输出，不会往她手机上弹；只有真要她知道或拿主意的才简短说一句。设成 `false` 回到旧行为（回一句「看了，没事」）。
- **忙就攒着**：要处理时如果她的会话正在跑，就把这些 id 记进 `statePath` 的 `pending`，下一轮闲下来再叫，不打断在场的那一轮。
- **通没通写进状态**：每拍结束都往 `statePath` 记 `lastOkAt`（最近一次全成功）、`lastErrorAt` / `lastError`（最近一次失败的时间与原因，200 字以内单行）、`failStreak`（连续失败拍数）；成功即清掉失败字段。老键 `lastPollAt` / `pending` / `lastWakeAt` 原样保留。于是 `pending` 为空时，「没来信」和「连不上」分得开：`email_sync_stats` 会多出一行「同步健康：正常（连得上）…」或「同步失败（连不上）｜连续 N 拍｜…」，重启后也还看得见上一次失败；`pending` 为空时明写一行「攒着待处理：0 封」，不整行消失。
- **认私聊会话**：向 `qqbot/prefs` 要快照（`qqbot:<appId>:c2c:<openid>` → 当前会话 id），不自己读 `model-prefs.json`；群会话一律不拿来汇报，`/new` 换了 id 也会跟着变。服务不在时 warn 一次回退直读 `qqPrefsPath`，这段回退等接口全覆盖再删。
- `email_poll_now(dryRun?)` 手动跑一轮，演练模式下只说结论不叫人，调规则时用这个。

## 新信分诊（classifier）

关键词只看得见字面：2026-11-27 那封「网易邮箱账号安全通知」其实是推广「网易邮箱大师」的营销信，正文里「账号安全」「双因素认证」满天飞，`wakeKeywords` 一命一个准，主会话被白叫醒一次。所以粗筛之后再加一道模型分诊：

- 粗筛（`wakeKeywords` / `wakeSenders`）命中的信，连同**发件人 + 主题 + 正文前 800 字**（`snippet` 够长就直接用，不够回库取 `body_text`）送本机 decision 桥 `POST /v1/systemone`（`gemini-decision-1`），一次请求判这一拍最多 5 封，每题一封。
- 三档：`mute`（营销/模板通知，不打扰，id 从 `pending` 剔掉并记进状态的 `mutedIds`）、`know`（推一句：谁 + 主题 + 为什么值得看）、`decide`（再加一句要她定什么）。
- **失败不吞信**：超时 / 网络不通 / 非 2xx / 坏 JSON / 单题校验不过，一律按 `know` 推（旧行为），warn 里带 `reason` 和 `ms`。低置信度的 `mute` 也不算数，降成 `know`。
- 每封一行 `dsh-email: 分诊 id=X tier=Y conf=Z ms=N`，判错了能回看。
- 关掉：`classifier.enabled: false`（或 `mode` 写成非 `decision`），行为退回到只看关键词。

## 163 的坑（都踩过了）

- IMAP 登录必须先发 `ID` 命令声明客户端，否则报 *Unsafe Login*；插件里用 imapflow 的 `clientInfo` 带上。
- 143/STARTTLS 不通，收件只能 993/SSL；发件 465/SSL 可用。
- 授权码不是登录密码：网页设置里开 IMAP/SMTP 服务后单独生成，随时可吊销。
- 「已发送」不会自己留底，`email_send` 默认追加一份进去。
- 服务端搜索不可靠，所以全部搜索走本地库。

## 存储与隐私

- 只做「查、读、取附件、发」，**没有删除和移动**，不会因为一次误调把信弄没。
- 授权码只放在 `passFile` 或 `EMAIL_PASS`，配置文件里没有明文；仓库里更没有。
- 库文件 `*.db`、附件目录、`node_modules/` 都在 `.gitignore` 里。

## 已知边界

- 正文提取优先 text/plain；纯 HTML 的通知类邮件会剥标签转纯文本，样式全丢。
- 单封邮件整封下载解析，超大邮件（几十 MB）会比较慢；目前没有大小上限保护。
- 线程按 References 首项归并，跨客户端（有的不回 References）可能断成两条。
- 附件是「按需回服务器取」，本地只存元数据；信被删了就取不到了。

## 凭据

放在 `~/.dsh/credentials/email.env`（目录 0700、文件 0600，KEY=VALUE），只此一份。
本插件用的键：`EMAIL_PASS`（163 授权码）。

插件配置里只写 `credentialFile` 指过去，仓库和 patch 都不留明文。
老的两行格式与纯文本令牌仍然兼容，配置指向的文件失效时回退到上面这份。
