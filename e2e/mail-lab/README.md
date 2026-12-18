# Lightspeaker 隔离邮件演练环境

`mail-lab.mjs` 是给正式 Host 联调使用的本机 Roundcube/GreenMail 资产启动器。它不导入旧仓代码，不复用旧仓运行状态，也不监听局域网：Roundcube、SMTP 和 IMAP 都只绑定 `127.0.0.1`。旧展览目录只在 `prepare` 阶段作为只读的开源资产来源，运行时复制到独立的 `E:\Lightspeaker-Acceptance-20261219\mail-lab\runtime`（实际路径由调用方传入）。用户版已有独立运行树时，`start`、`reset`、`health` 和 `stop` 不需要旧仓路径；Windows 一键入口见 [`scripts/mail-lab/README.md`](../../scripts/mail-lab/README.md)。

运行只需要 Node 24 和 JDK 23。Node 路径按本机约定使用 `E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe`；Java 可通过 `MAIL_LAB_JAVA` 或 `--java` 指定。脚本不会保存 `MAIL_LAB_PASSWORD`，也不会把它写入日志、证据或命令行。

## 一次准备与自检

下面的源目录和实验目录都由调用方显式提供。源目录可以是旧展览仓的 `runs\exhibition`，也可以是包含该子目录的旧仓根目录；脚本只读取其中的下载包和已解压的 Roundcube/PHP 资产。不要把个人账号、密钥或业务数据放进源目录。

```powershell
$node = 'E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe'
$lab = 'E:\Lightspeaker-Acceptance-20261219\mail-lab'
$source = '<legacy-exhibition-root-or-runs-exhibition>'
$java = '<jdk-23-java.exe>'

& $node e2e/mail-lab/mail-lab.mjs prepare `
  --lab-root $lab --source-root $source --java $java
```

`prepare` 会核对 Roundcube 1.7.7、PHP 8.4.28 和 GreenMail 2.1.18 的固定 SHA-256，再把需要的运行资产放进独立目录。旧目录不会被改写。若路径含中文，脚本仍可用 Node 读取源文件；外部 Java/PHP/tar 只接触 ASCII 的隔离运行树。

## 启动、健康检查和复位

密码由当前 PowerShell 进程生成并传给 GreenMail。不要把真实密码或下面的随机值提交到仓库；同一进程环境要供 Host、`verify` 和 `reset` 复用。

```powershell
# 也可以直接运行 scripts/mail-lab/start.cmd，由它安全询问本轮密码。
# 若由 Host 同进程启动，请在当前 PowerShell 进程设置操作者自己的临时值。
$env:MAIL_LAB_ROOT = $lab
$env:MAIL_LAB_SOURCE_ROOT = $source
$env:MAIL_LAB_JAVA = $java

& $node e2e/mail-lab/mail-lab.mjs start
```

默认端点是：

| 服务 | 端点 |
| --- | --- |
| Roundcube | `http://127.0.0.1:15180/` |
| GreenMail SMTP | `127.0.0.1:15225` |
| GreenMail IMAP | `127.0.0.1:15143` |

账号始终是合成账号 `sender@exhibit.test`、`lin@exhibit.test` 和 `chen@exhibit.test`，三者使用当前进程的同一个临时密码。脚本只负责环境，不为 Host 预填收件人、主题、正文或审批决定。

另开终端可以在不接触密码的情况下查服务状态和停止本次监督进程：

```powershell
& $node e2e/mail-lab/mail-lab.mjs health --lab-root $lab
& $node e2e/mail-lab/mail-lab.mjs stop --lab-root $lab
```

`health` 只有在监督进程、SMTP、IMAP 和 Roundcube HTTP 都可达时才返回 `ok: true`。端口被其他进程占用时启动会退出并报告端口，不会停止已有服务。`reset` 只删除本实验自己的 `state\rounds`，重新创建 GreenMail 内存邮箱和 Roundcube SQLite；它要求当前进程仍提供同一个 `MAIL_LAB_PASSWORD`：

```powershell
& $node e2e/mail-lab/mail-lab.mjs reset --lab-root $lab
```

复位后要重新读取页面和收件箱，不能复用上一轮的页面坐标、Cookie、审批或旧结果。GreenMail 邮件本来只在本轮 Java 进程内存在；需要保留的脱敏验收证据由调用方在停止前另行保存。

## 独立双收件箱查证

`verify` 使用独立的 IMAP 客户端逻辑，不读取 Roundcube SQLite、Host 事件或模型工具结果。调用方在用户完成当前决定并确立期望结果后，准备一个只属于本轮的期望文件；拒绝路径可把两个值都写为 `null`，表示两个收件箱都应没有匹配邮件。该文件不应预置到仓库。

```json
{
  "lin@exhibit.test": { "subject": "当前确认单主题", "body": "当前确认单正文" },
  "chen@exhibit.test": null
}
```

运行查证时复用密码环境变量：

```powershell
& $node e2e/mail-lab/mail-lab.mjs verify `
  --lab-root $lab --expect-file '<current-expectation.json>'
```

输出只包含每个箱子的邮件总数和是否匹配，不打印邮件正文或凭据。`verify` 的结果只证明本机 GreenMail 的实际收件事实，不证明外部邮件已送达。

## 独立冒烟验收

`smoke` 会生成进程内随机密码，独占端口启动一轮环境，实际登录 Roundcube 并检查撰写页，然后通过本机 SMTP 投递两封合成邮件，用独立 IMAP 分别核对 `lin` 和 `chen`，停止后重启一轮并确认两个收件箱为空。它不会接入模型、浏览器桌面、外部网络或真实收件人：

```powershell
& $node e2e/mail-lab/mail-lab.mjs smoke `
  --lab-root $lab --source-root $source --java $java
```

脱敏结果写入 `<lab-root>\evidence\smoke-*.json`。`started`、`roundcubeLogin`、`compose`、`sent`、`verified`、`reset` 和 `emptyAfterReset` 全为 `true` 才算该环境自检通过。`smoke` 不能代替正式 Host 的确认单、改口、拒绝和批准验收；它只证明服务启动、实际协议、独立查账和复位边界可用。

## 给 integration 的调用约定

启动后把下面三项作为本次 Host 的隔离环境配置，不能回退到旧仓固定端口：

```text
MAIL_HOST=127.0.0.1
MAIL_SMTP_PORT=15225
MAIL_IMAP_PORT=15143
MAIL_WEB_ORIGIN=http://127.0.0.1:15180/
MAIL_ACCOUNTS=sender@exhibit.test,lin@exhibit.test,chen@exhibit.test
```

Host 的正式写入仍须由 Review/Execution 产生一次性决定，投递后由独立 `verify` 查账；本工具不提供自动批准、固定答案或绕过产品入口的发送捷径。若 integration 使用自定义端口，应在启动和 `verify` 时同时传入 `--smtp-port`、`--imap-port`、`--http-port`，并把端点记录到联调证据中。

## 便携 Host 同进程演练

`portable-drill.mjs` 由 `scripts/mail-lab/drill-*.cmd` 调用。它在同一 orchestrator 中启动本地 Roundcube/GreenMail 与便携包内的 `scripts/run-host.cjs`，把临时密码只放入两个子进程的环境；不传入命令行、不写入 round metadata、不复制个人 `.env`。Host 使用独立端口、独立 data 目录、`about:blank` 和无模型配置，个人 Host 的 `config/user.json` 不参与。

演练开始时会输出 Host 与 Roundcube 地址，并把 Host health 中的 `mailboxVerification` 作为启动条件。操作者仍需手动登录合成 Roundcube；脚本不替用户填任务、修改字段、发送邮件或批准。`reset` 会换用新的 Host data 目录并重新创建空的 GreenMail/Roundcube 轮次，随后应重新调用 Host-owned `captureMailboxBaseline`。

智能入口是同一 orchestrator 的显式 `smart-start`/`smart-reset` 命令。它要求调用方给出外部 `.env` 路径，校验 `OPENAI_API_KEY`，从同一文件读取模型和可选 `DASHSCOPE_*` 语音字段，并把 `--env-file` 交给正式 Host。Host 以可见模式打开当前 Roundcube loopback origin，启用隔离范围的受审 commit 和敏感登录字段；个人 Host 的默认配置、外部来源和任意导航不被扩大。没有实际用户任务和登录时，智能入口只报告已配置，不宣称模型已完成邮箱操作。

`browser-login-probe.mjs <Roundcube URL> --visible` 是独立的只读页面探针：它通过现有 `BrowserExecutionPort` 打开真实 Chromium，确认 Roundcube 登录控件可见，但绝不填账号或改动页面。正式智能演练的登录和任务仍由操作者完成。
