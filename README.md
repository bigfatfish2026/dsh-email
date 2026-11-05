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
| `notifyCommand` | 定时同步发现新信时调用的外部命令，话术当第一个参数（`~/fatfish/notify.sh` 就是 QQ 推送） |

## 自动处理（autoHandle）

`pollMinutes > 0` 就定时同步（默认 15 分钟）。新信先静默入库；只有命中 `wakeKeywords`（主题/摘要子串）或 `wakeSenders`（发件人子串）的那些，才会叫醒鱼鱼自己开一轮去读、去回。

- **不会逐封打扰**：没命中的信连提都不提，只在库里躺着等 `email_search`。
- **不用管的信不出声**：`quietWhenUnneeded: true`（默认）时，被叫醒读完发现不用她管的信，鱼鱼一个字都不输出，不会往她手机上弹；只有真要她知道或拿主意的才简短说一句。设成 `false` 回到旧行为（回一句「看了，没事」）。
- **忙就攒着**：要处理时如果她的会话正在跑，就把这些 id 记进 `statePath` 的 `pending`，下一轮闲下来再叫，不打断在场的那一轮。
- **认私聊会话**：向 `qqbot/prefs` 要快照（`qqbot:<appId>:c2c:<openid>` → 当前会话 id），不自己读 `model-prefs.json`；群会话一律不拿来汇报，`/new` 换了 id 也会跟着变。服务不在时 warn 一次回退直读 `qqPrefsPath`，这段回退等接口全覆盖再删。
- `email_poll_now(dryRun?)` 手动跑一轮，演练模式下只说结论不叫人，调规则时用这个。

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
