# Windows 本机隔离邮箱一键入口

这组脚本只负责启动和管理本机合成 Roundcube/GreenMail，不启动 Host，不打开浏览器，不填写任务，不点击发送，也不替用户批准。正式 Host 的邮箱 reader 会从同一 PowerShell 进程读取 `MAIL_LAB_PASSWORD`、`LIGHTSPEAKER_MAIL_IMAP_HOST` 和 `LIGHTSPEAKER_MAIL_IMAP_PORT`。

## 用户版的最少步骤

foundation 便携包不打包 Java、PHP、Roundcube 或 GreenMail。用户版只需把已经准备好的独立资产目录放在 E 盘，并将 `LabRoot` 指向该目录；第三方体积不进入产品包，旧仓也不会在运行时导入。当前验收机已经准备好：

```text
E:\Lightspeaker-Acceptance-20261219\mail-lab
```

便携包构建应按同目录的 [`PORTABLE-CONTENTS.txt`](PORTABLE-CONTENTS.txt) 复制入口脚本和 `e2e` 启动器，但不要把第三方运行树或验收状态打进包。

在产品根目录打开 PowerShell：

```powershell
& .\scripts\mail-lab\start.cmd
```

脚本会自动寻找 Node 24、JDK 23 和独立运行树中的 PHP。第一次启动时只在终端内安全询问一个本轮合成邮箱密码；输入自己记得住的临时密码，不要使用真实账号密码。密码不会出现在命令行、日志、证据或文件中。

启动成功后，手动在浏览器打开：

```text
http://127.0.0.1:15180/
```

使用 `sender@exhibit.test`、`lin@exhibit.test` 或 `chen@exhibit.test` 加刚才输入的临时密码登录。三者只存在于本轮本机 GreenMail，邮件不会发往外部。

另开 PowerShell 可检查或停止本次隔离服务：

```powershell
& .\scripts\mail-lab\health.cmd
& .\scripts\mail-lab\check.cmd
& .\scripts\mail-lab\stop.cmd
```

复位会停止本轮服务、清除本实验自己的 Roundcube/GreenMail 状态并用同一密码建立空箱。若服务由另一终端启动，复位终端必须重新输入同一个密码；脚本不会从磁盘恢复凭据：

```powershell
& .\scripts\mail-lab\reset.cmd
```

### 便携包的中文隔离入口

便携包另外生成四个中文入口：`启动隔离邮箱.cmd`、`启动智能隔离邮箱.cmd`、`检查隔离邮箱.cmd`、`停止隔离邮箱.cmd`。它们调用 `portable-entry.ps1`，默认要求独立的 `E:\Lightspeaker-Portable-MailLab`，并拒绝当前 acceptance 目录及其子目录；默认 Host/SMTP/IMAP/Roundcube 端口为 `16890/16725/16743/16780`，和 acceptance 的端口不同。若端口被占用，入口只失败，不停止占用者。

先把可信来源的 `runtime\assets` 放进独立 LabRoot，再双击 `启动隔离邮箱.cmd`。该入口只启动本机合成邮箱和不含模型的 Host，不填写任务、不发送、不批准；密码由 `drill.ps1` 在当前进程中隐藏询问，不写入文件、参数或日志。需要模型时才使用 `启动智能隔离邮箱.cmd`，并手动选择获准的外部 `.env`；它仍不能替用户作出确认。不要直接双击带有 acceptance 默认参数的高级 `smart-start.cmd`，除非显式传入独立 `-LabRoot` 和一组空闲端口。

若用户只需要协议和复位回归，不需要登录密码，可以运行：

```powershell
& .\scripts\mail-lab\smoke.cmd
```

该命令使用进程内随机密码，实际检查 Roundcube 登录页、撰写页、SMTP/IMAP 双箱查证和复位后的空箱，结束时自动关闭自己启动的进程。端口被别人占用时会失败，不会停止对方服务。

## Host reader 的同进程约定

若要在同一个 PowerShell 进程随后启动 foundation Host，请直接调用 `.ps1`（不要调用会创建新 PowerShell 子进程的 `.cmd`），并使用 `-Detached`：

```powershell
& .\scripts\mail-lab\mail-lab.ps1 -Command start -Detached
# 仍在这个 PowerShell 进程中启动 foundation 便携 Host
& .\start.ps1 --check
```

脚本会设置以下短期环境变量，产品只读取需要的邮箱配置：

```text
MAIL_LAB_PASSWORD=<当前进程内临时值>
LIGHTSPEAKER_MAIL_IMAP_HOST=127.0.0.1
LIGHTSPEAKER_MAIL_IMAP_PORT=15143
MAIL_LAB_IMAP_PORT=15143
MAIL_LAB_SMTP_PORT=15225
```

`MAIL_LAB_PASSWORD` 不能写入 `.env`、JSON、截图或命令行。Host 仍必须由 Review/Execution 生成一次性确认和派发；reader 只做独立 IMAP 查证，不能发送或修改邮件。

## 开发者准备独立资产

用户不需要这一步。只有在独立 E 盘资产尚未准备时，开发者才显式给出只读开源资产目录：

```powershell
& .\scripts\mail-lab\prepare.cmd `
  -LabRoot 'E:\Lightspeaker-Acceptance-20261219\mail-lab' `
  -SourceRoot '<read-only exhibition asset root>'
```

`prepare` 会校验 Roundcube 1.7.7、PHP 8.4.28、GreenMail 2.1.18 的 SHA-256，并把副本放进独立 `LabRoot\runtime`。它不会修改源目录。便携包本身不应把私人 `.env`、密钥或旧仓数据放进资产目录。

## 端口和边界

| 服务 | 默认端点 |
| --- | --- |
| Roundcube | `http://127.0.0.1:15180/` |
| GreenMail SMTP | `127.0.0.1:15225` |
| GreenMail IMAP | `127.0.0.1:15143` |

端口可通过 `-SmtpPort`、`-ImapPort`、`-HttpPort` 传给 `mail-lab.ps1`；Host reader 必须同步使用新的 IMAP 端口。所有监听器固定为本机回环地址。没有真实手机、外部邮箱或用户批准证据时，不得把这套本机环境报告成外部投递或现场语音通过。

## 一键真实 Host 演练（与个人 Host 分开）

`start.cmd` 只管理邮箱，适合个人 Host 已经在别处运行的情况。需要让同一临时密码同时进入邮箱和便携 Host 时，使用 `drill-start.cmd`；它由一个 orchestrator 同时启动邮件服务与便携包内的 `run-host.cjs`，不会读取或修改个人 `config/user.json`：

```powershell
& .\scripts\mail-lab\drill-start.cmd `
  -HostRoot 'E:\Lightspeaker-Acceptance-20261219\portable-mail-test' `
  -LabRoot 'E:\Lightspeaker-Acceptance-20261219\portable-mail-test\mail-lab' `
  -HostPort 15890 -SmtpPort 15625 -ImapPort 15643 -HttpPort 15680
```

该命令只询问一次临时密码。成功输出会同时给出 Host 与 Roundcube 地址；手动打开 Roundcube 后可登录合成账号。Host 默认 `about:blank`、不开浏览器、不配置模型、不允许 commit；`/api/health` 必须报告 `mailboxVerification: true`。它不会填写任务、改值、点击发送或替用户确认。

复位会停止这一轮的 Host 和邮箱，建立新的 Host data 目录和新的 GreenMail/Roundcube 轮次，再启动同一组端点：

```powershell
& .\scripts\mail-lab\drill-reset.cmd ...
& .\scripts\mail-lab\drill-health.cmd ...
& .\scripts\mail-lab\drill-stop.cmd ...
```

`drill-health.cmd` 同时检查 Host 与邮件服务；`drill-stop.cmd` 只停止本演练在 metadata 中登记且能核对归属的进程。便携包要复制的入口清单见 `PORTABLE-CONTENTS.txt`。第三方资产仍通过 `LabRoot` 指向 E 盘独立目录，不打进便携包。

## 智能体邮箱演练（显式选择）

需要真实模型和可见隔离 Edge 时，使用 `smart-start.cmd`，不要把个人 Host 的 `start.cmd` 当成演练入口：

```powershell
& .\scripts\mail-lab\smart-start.cmd `
  -HostRoot 'E:\Lightspeaker-Acceptance-20261219\portable-mail-test' `
  -LabRoot 'E:\Lightspeaker-Acceptance-20261219\portable-mail-test\mail-lab' `
  -EnvFile '<authorized external .env path>' `
  -HostPort 15990 -SmtpPort 15725 -ImapPort 15743 -HttpPort 15780
```

它只在本次显式选择后读取 `.env` 中的 `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`LIGHTSPEAKER_MODEL` 以及可选的 `DASHSCOPE_*` 语音字段；不会复制文件内容或写入产品配置。邮箱临时密码只询问一次，并与 Host reader 同进程传递。缺少模型凭据会在启动前明确报错；缺少语音字段只报告语音不可用，使用 `-RequireVoice` 时才阻止启动。

智能模式的 Host 只批准当前 Roundcube loopback origin，启动 `--visible --allow-commit --allow-sensitive-fields`，但每个受审写入仍须经过 Review、Execution 最终复查和独立邮箱查账；它不会自动提交任务、发送或批准。启动输出会给出 `/manage`、`/phone`、Roundcube 和一次性配对 URL。用户应手动登录 Roundcube 一次；可见浏览器在用户通过 `/manage` 配对并提交明确任务后打开当前 Roundcube 页面。

智能模式不会把模型 key、邮箱密码或配对 URL 写入日志；`smart-health.cmd` 只输出 `modelConfigured`、`mailboxVerification`、端点和轮次 ID。离线 `drill-start.cmd` 仍保留，默认不读模型、不允许 commit。

如需只验证真实 Chromium 是否打开了当前 Roundcube 登录初态，可在智能演练运行期间执行：

```powershell
$env:MAIL_WEB_ORIGIN = 'http://127.0.0.1:15780/'
& .\e2e\mail-lab\browser-login-probe.mjs $env:MAIL_WEB_ORIGIN --visible
```

该探针只观察登录控件和页面标题，不填账号、不改值、不发送、不批准；正式智能演练仍由用户手动登录并提交明确任务。
