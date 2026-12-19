# Lightspeaker V2 运行与验收

这份说明只描述新仓库的正式 Host 入口。旧展览目录只用于隔离环境回归，不会被 Host 在运行时导入，也不会代替新版本的验收。

## 1. 普通电脑：双击可体验

拿到便携产品包后，在包目录按下面顺序操作，不需要打开 PowerShell：

1. 双击 `setup.cmd`，只填写授权的 `.env` 路径、明确允许打开的起始网页和模型；首次设置只保存路径，不复制密钥。
2. 双击 `check.cmd`，确认 Node、Edge、Host 入口和配置状态正常。
3. 双击 `start.cmd`，使用电脑管理入口完成本机配对确认；手机端打开启动输出或管理页显示的一次性配对链接。
4. 体验中可在手机按“暂停/停止”、改口、重听、拒绝或批准；需要切换使用者时先断开当前手机，再开始新任务。
5. 双击 `check.cmd` 查看健康状态；结束时双击 `stop.cmd`。它只关闭本包登记的 Host，不回滚已经发生的外部变化。

默认包只监听本机并使用隔离 Edge 配置，不接管用户现有窗口；没有 API 密钥也能启动入口和自检，但不会声称完成模型任务。手机跨局域网体验必须另外配置 LAN HTTPS 证书，不能把本机 HTTP 页面转发给手机。

## 2. 开发/联调：干净目录启动

在 Windows PowerShell 中，从解压后的产品目录开始。启动器优先使用产品包内的 Node 24；不要把开发机路径写进产品配置。

```powershell
$productRoot = (Get-Location).Path
Set-Location $productRoot
$env:NODE_USE_ENV_PROXY = '1'
& .\scripts\start.ps1 --check
```

首次使用先完成依赖安装和构建（具体命令以根目录 `package.json` 为准），然后执行不接触模型、浏览器和邮件的预检：

```powershell
& .\scripts\exhibition\preflight.ps1
```

预检输出只报告可执行文件、端口和路径是否可用，不输出密钥。若要检查历史展览的隔离 Roundcube/GreenMail/审批代理，显式指定旧目录；这一步不会把旧目录加入产品依赖：

```powershell
$oldRoot = Read-Host 'Optional legacy exhibition directory (blank to skip)'
if ($oldRoot) { & .\scripts\exhibition\preflight.ps1 `
  --old-root $oldRoot `
  --probe-old
}
```

`--probe-old` 使用一次性合成密码和本机回环服务，只验证启动、就绪和关停；不会发往外部收件人。若端口被占用，先查明归属，不要停止不属于本次运行的进程。

## 3. 模型和浏览器

Host 不默认读取任何开发机 `.env`。需要真实模型时，用明确选项读取只允许的变量（`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`LIGHTSPEAKER_MODEL` 等）；需要本轮隔离邮箱查证时，可另外提供 `LIGHTSPEAKER_MAIL_IMAP_PORT` 与 `LIGHTSPEAKER_MAIL_PASSWORD`（或 mail-lab 进程变量）。不会复制整份文件、不会把密钥传给网页或写进日志。

```powershell
$envFile = Read-Host 'Authorized env file containing OPENAI_API_KEY (blank for no-model startup)'
if ($envFile) { & .\scripts\start.ps1 --check --env-file $envFile } else { & .\scripts\start.ps1 --check }
```

确认预检结果后，先选择本次明确允许的起始网页和来源 origin；两者留空时 Host 只启动手机入口，不会猜测或打开任意网站。`--host 0.0.0.0` 仅在需要同一局域网内手机访问时使用；默认 `127.0.0.1` 只适合电脑本机体验。`--visible` 是隔离浏览器可见模式，未指定时使用无头模式。`--open` 才会让 Host 打开一个独立 Edge 窗口，默认不会抢占用户当前窗口。

```powershell
$browserUrl = Read-Host 'Approved starting webpage URL (blank keeps browser disabled)'
$browserOrigin = if ($browserUrl) { ([Uri]$browserUrl).GetLeftPart([UriPartial]::Authority) } else { '' }
$hostArgs = @('--model', 'gpt-6.1-terra', '--visible', '--port', '4780')
if ($envFile) { $hostArgs = @('--env-file', $envFile) + $hostArgs }
if ($browserUrl) { $hostArgs += @('--browser-url', $browserUrl, '--approved-origin', $browserOrigin) }
# 可选：仅记录模型、请求编号、token 计数和决定类型，不写 prompt/截图/API key。
# $hostArgs += @('--model-usage-file', (Join-Path $productRoot 'acceptance-data\model-usage.jsonl'))
# 可选：记录模型请求/响应时间、决定摘要和 no-progress 事件；同样不写 prompt/截图/密钥。
# $hostArgs += @('--agent-trace-file', (Join-Path $productRoot 'acceptance-data\agent-trace.jsonl'))
& .\scripts\start.ps1 @hostArgs
```

启动输出会给出一次性配对 URL。手机必须和展机在同一受控网络，打开 URL 后提交设备名；电脑本地页面确认这次配对，手机端只得到当前任务的脱敏状态、确认内容和控制按钮，原始事件、令牌和完整页面证据留在 Host/执行器一侧。

电脑确认页是同一 Host 的 `/manage`（只允许本机访问）；手机配对请求未在此页确认前不会获得会话。不要把管理页或配对令牌转发给其他设备。

没有 API 密钥时仍可启动入口和检查配对，但不能声称已完成真实模型任务；`/api/health` 的 `modelConfigured` 必须为 `true` 才可进行模型联调。

手机跨局域网访问必须显式选择 `lan-https`，提供绑定到私有网卡的地址、与 origin 匹配的证书和私钥；不使用 `0.0.0.0`，不把 HTTP loopback 页面冒充为手机安全入口：

```powershell
& .\scripts\start.ps1 --env-file $envFile --phone-mode lan-https `
  --bind-host '<展机私有 IPv4>' --phone-origin 'https://<展机主机名>:4780' `
  --tls-cert '<证书 PEM 路径>' --tls-key '<私钥 PEM 路径>'
```

## 4. 正式入口能做什么

- 统一通过 `observe` / `act` 模型循环提出下一步；模型提议不等于执行许可。
- `Review` 决定观察、补证、等待用户批准或停止；唯一的真实输入路径由 `Execution` 持有。
- 每次执行后由 `Verifier` 逐项查证；Host 不根据模型自述或点击回执报告成功。
- 手机的暂停、取消和改口先关闭执行器当前代次，再归并任务事实；迟到模型结果会被丢弃。
- 用户可在等待批准时重听、拒绝或改口。正式批准必须绑定当前审批编号和修订，批准一次即消费。

## 5. 隔离邮件联调

邮件联调必须先启动本轮独立的 `e2e/mail-lab/` 环境，再把同一进程范围内的合成密码和 IMAP 端口传给 Host。Roundcube、SMTP、IMAP 均只监听 loopback；旧展览目录只在 `prepare` 时作为只读开源资产来源。

```powershell
$node = '<Node 24 executable>'
$labRoot = '<ASCII-only isolated lab directory>'
$sourceRoot = '<legacy asset source used only by prepare>'
$java = '<JDK 23 executable>'
$env:MAIL_LAB_PASSWORD = '<new synthetic password, never a real account password>'
$env:MAIL_LAB_ROOT = $labRoot
$env:MAIL_LAB_SOURCE_ROOT = $sourceRoot
$env:MAIL_LAB_JAVA = $java
$env:LIGHTSPEAKER_MAIL_ACCOUNTS = 'lin@exhibit.test,chen@exhibit.test' # 本轮要查的新/旧收件箱；按当前隔离账号调整
& $node e2e/mail-lab/mail-lab.mjs prepare --lab-root $labRoot --source-root $sourceRoot --java $java
& $node e2e/mail-lab/mail-lab.mjs start
```

另一个受控 PowerShell 窗口用同一进程内密码启动 Host，并显式把 Roundcube URL 和 origin 作为浏览器授权范围。不要把密码写进仓库、任务脚本或网页；不要预填收件人、主题、正文或审批决定。停止或复位前先保存仅含计数、状态和 UID 的脱敏证据：

Host 进程还应显式设置 `LIGHTSPEAKER_MAIL_IMAP_PORT` 和本轮要检查的新/旧收件箱 `LIGHTSPEAKER_MAIL_ACCOUNTS`；这样批准后的独立查账才会同时检查目标收件箱与未获批准的旧收件箱。

```powershell
& $node e2e/mail-lab/mail-lab.mjs health --lab-root $labRoot
& $node e2e/mail-lab/mail-lab.mjs verify --lab-root $labRoot --expect-file '<expectation file inside labRoot>'
& $node e2e/mail-lab/mail-lab.mjs stop --lab-root $labRoot
```

`verify` 的期望文件必须由操作者在当前审批与决定后依据当前业务内容准备；拒绝路径应明确要求目标收件箱没有本轮新邮件。它只查本轮 GreenMail/IMAP，不代表外部邮件送达。

正式模型验收可以把“登录”作为一次前置条件：`e2e/host-preauth-run.mjs` 在同一个正式 Host 进程内用当前进程的合成密码完成一次隔离 Roundcube 登录，然后才打开手机 API。密码只进入前置登录函数，不进入任务文本、模型请求或确认卡；后续查信、撰写、改口、拒绝和批准仍必须由模型和手机正式路径完成。需要给非空收件箱准备一封本地通知时，使用仅限 loopback 的 `e2e/mail-preseed.mjs`，把收件人限定为 `*@exhibit.test`，不要把它当作模型答案或发送路径。

```powershell
$env:MAIL_LAB_PASSWORD = '<本轮新合成密码>'
& $node e2e/mail-preseed.mjs --from lin@exhibit.test --to sender@exhibit.test `
  --subject 'Synthetic isolated notice' --body 'A local notice for the model to read.'
& $node e2e/host-preauth-run.mjs --env-file $envFile --browser-url $mailOrigin `
  --approved-origin $mailOrigin --allow-commit --port 4795
```

## 6. 端到端验收

验收脚本不会替操作者填写官网答案、猜收件人或自动批准。必须把操作者明确输入的任务传入 `--task`；若要测试批准或拒绝，显式选择 `--decision`。

任务权限默认是只读。需要允许产生后果的任务时，必须由操作者明确选择 `--scope ask_before_commit`；这只提高任务上限，仍不替代当前确认单、手机决定或独立结果查证。`draft` 只允许草稿修改，`read` 不允许提交。

```powershell
& .\e2e\host-smoke.ps1 `
  --base-url http://127.0.0.1:4780 `
  --pairing-url '<启动输出中的一次性配对 URL>' `
  --approve-pairing `
  --scope read `
  --task '由操作者填写本次真实任务，包含只读范围和希望核对的来源' `
  --decision reject
```

一项任务需要依次处理多张确认单时，用逗号分隔的 `--decisions`（例如登录批准后拒绝发送：`--decisions approve,reject`）。脚本只提交操作者指定的手机协议决定，不填写页面字段，也不替代独立邮箱查账。

模型提出澄清问题时，操作者可用 `--answer '你的明确回答'`，或用 `--answers '第一条回答||第二条回答'` 逐条提交；脚本不会替你生成答案、改收件人或批准提交。

`host-smoke` 默认在 60 秒没有手机状态/事件进展时报告 `stalled` 并退出；可用 `--stall-timeout <毫秒>` 调整。它只报告并保留可查状态，不会替模型继续操作。

批准路径只在操作者已经听清并确认 Host 当前审批卡片后运行。不得把脚本中的示例文本当成真实业务答案，也不得对私人或外部收件人发送邮件。隔离邮件场景只能使用本次启动的 Roundcube/GreenMail 和合成账号；实际收件核验必须独立于模型工具。

正式隔离邮箱联调可用 `e2e/host-mail-acceptance.mjs` 管理一轮本机 GreenMail、同进程登录前置条件和正式手机协议。首次使用新的 `--lab-root` 时同时传 `--source-root '<旧展览开源资产根目录>'`，脚本会先准备独立运行树。它要求操作者提供 `--task`、`--decision` 以及（批准时）独立查账所需的当前期望字段；脚本不会填写字段、替模型按键或生成决定。Roundcube 的已发送副本保存若导致长等待，应先按启动输出报告“核实中”，不要重发。

最近一次受控回答→继续证据位于 `E:\Lightspeaker-Acceptance-20261219\host-answer-controlled-lane2\run`：模型先提出澄清，操作者通过正式手机命令提交带当前 `questionId` 的回答，随后 Terra 继续撰写并读回收件人、主题和正文；5 次请求共 30,283 tokens，独立 IMAP 三个合成账号均无新增。该目录只作脱敏诊断，重跑时必须换新的 `--lab-root`、`--run-root` 和端口。三轮拒绝确认演练分别位于 `host-mail-reject-formal`、`host-mail-reject-answer`、`host-mail-reject-double-answer`；它们均在模型重复澄清时由 60 秒 stall 保护停止，独立 IMAP 仍零新增，不能当作正式拒绝终态。

最新同初态对照：`mail-approve-async-final3/run` 真实出现审批卡并由手机批准，IMAP 独立读回 lin 新增恰好一封，parserDiagnostic 已核对 sender、收件人、主题、正文和 messageId；Task 已持久 `waiting_verification`、operation `unknown` 和 `verification.pending`，但本轮 60 秒内独立 reader 尚未完成最终 confirmed/terminal，不能报告产品成功。旧 `mail-reject-final/run` 在同样委托下回答拒绝后没有审批卡，模型转为“当前观察没有与这段回答直接对应的官网原文或可核对字段……”澄清，approval 为空；三箱 IMAP 零新增。批准轮最新 10 次请求/116,645 tokens；拒绝轮 11 次请求/114,222 tokens；两组使用独立 lab/profile/端口，不混用初态。

最新结构化拒绝验收位于 `E:\Lightspeaker-Acceptance-20261219\mail-reject-card-final\run`：不提供任何 `--answer`，Terra 自主完成撰写并生成 Host 审批卡，手机协议发送 reject；Task 事件包含 `approval.issued` 与 `approval.decided: rejected`，终态 paused，sender/lin/chen 三箱均零新增。该轮 11 次请求、123,866 tokens（输入 123,047、输出 819、缓存输入 19,217）。`host-smoke` 现对 `waiting_verification` 只等待独立核验 grace，不会重派浏览器或在 grace 内关闭 Host。

最新批准终态位于 `E:\Lightspeaker-Acceptance-20261219\mail-approve-final4\run`：审批→批准→Task/手机 `completed/succeeded`，operation `verified`，lin 新增 1 封。12 次请求、145,098 tokens（输入 144,213、输出 885、缓存输入 20,964）。独立查账核对 sender、收件人、主题、Message-ID 正确，但实际正文为 `Controlled approval body`，委托期望为 `Controlled approval body.`，因此本轮标为“终态成功但业务正文存在末尾句号差异”，不能当作字段完全匹配成功。

如果模型回答后重复提出相同“批准/拒绝”问题，先检查 loop 的 fact projection 是否保留 `clarification.answer` 的 `text/questionId`，再重跑；不要用脚本继续代答或改写业务字段。Host Task 落库的 read facts 只保留可见语义、脱 query URL、观察引用、状态和失败原因，不保留 raw receipt、DOM、before/after 或隐藏控件。

实时查看状态：

```powershell
Invoke-RestMethod http://127.0.0.1:4780/api/health
```

随时停止：在 Host 终端按 `Ctrl+C`，或在手机按“停止”。暂停/取消未收到执行器确认时，界面必须显示“尚未确认”，不能把停播冒充为电脑已停止；如果动作可能已经发出，后续只做核验，不自动重试。

## 7. 当前能力边界

本机浏览器和隔离邮箱可以分别做协议、启动、拒绝、批准和查证测试；真实手机的麦克风、全双工外放、语音批准和展厅网络仍要在实机上单独记录。没有实机证据的项目标为“待真机”，不列为现场通过。跨站查询应更换真实目标并记录来源，不把邮箱演示脚本或固定答案当作通用性证据。
