# Lightspeaker 运行与验收

**先选体验方式。** 在电脑上体验时，使用本机管理页提供的手机预览。换成实体手机时，可以使用已配置的[公网手机入口](#公网手机入口运维预置后)，也可以在受信局域网中使用 HTTPS。隔离邮件另需测试环境。当前验收范围见[接续记录](docs/roadmap.md#当前接续记录)。

**先核对版本。** 新版管理页分为“设备”和“本机经验”。如果只有连接区和设备列表，就是此前的浏览器版。演示者双击中文启动入口后可以看到管理页和执行浏览器。后台自检可以在包目录依次执行 `start.cmd --headless`、`check.cmd`、`stop.cmd`，仅本次不打开可见窗口。

## 1. 从一个语音任务开始

### 电脑上先走一遍

1. 已预选网址和配置的中文本机版，直接双击 `启动光语者.cmd`。新便携包先双击 `setup.cmd`，选择已授权配置文件和起始网页，再双击 `start.cmd`。程序使用包内 Node，电脑需要可用的 Edge。没有模型凭据时可检查入口，无法完成自主任务。
2. 在电脑管理页的“设备”中生成一次性配对入口，选择在这台电脑打开手机体验。发出配对请求，回到管理页核对并允许本次设备。链接只对本次配对有效，不要转发给别人。
3. 在“设置”里保留“只查看”。若起始页是卢浮宫官网，点按说话，或展开“文字输入”并填写“帮我查查卢浮宫每周哪天闭馆”。等待时点“听进度”。如果想换个问题，在处理过程中改成“只查周一通常的开放时间”。若官网只列常规时段，不把它当成具体日期的开放承诺。折叠文字区不会暂停任务，进度更新也不会重新打开输入框。
4. 结果出来后直接问“刚才那条从哪里看到的”。可以重听答复，或者点“保存备忘”下载带来源的文字。手机支持系统分享时，由用户自行选择接收方式。换人前结束旧任务、撤销设备并复位。
5. 运行中用 `检查光语者.cmd` 检查状态。尚未启动时会报告服务未运行。用 `停止光语者.cmd` 或便携包 `stop.cmd` 关闭本包服务。关停不能撤回已发出的操作。

### 区分追问、备忘和常用做法

| 你想做什么 | 入口 | 会带走什么 |
| --- | --- | --- |
| 接着问同一件事 | 在“继续追问”中说话或输入 | 上一条回答和仍可用的事实。以只读方式继续，无需复述整段委托 |
| 留下一份查询结果 | 在公开回答下点保存备忘 | 将本次答案和出处下载到当前设备，适合离开后查阅 |
| 换一个问题，沿用查找方法 | 在符合条件的只读结果下展开“常用做法”，点“记住这次做法”。自己填写公开目标和步骤并确认保存 | 例如写“先看常规安排，再查临时公告”。选“用于下一项任务”，输入这次要查的内容，点“放入任务草稿”。到新输入框核对和修改，按发送后才开始 |

常用做法仅在当前配对页面会话中保留，按来源区分。刷新、断线或换人后需要重新填写。不要写个人资料、账号或密钥。没有有效来源、正在等待审批或当前任务可写时，不显示这个选项。

### 让电脑记住成功的查询方法

默认关闭。在多人共用的展机上，先确认要把本机已有方法提供给谁。

1. 先允许手机配对，再到电脑管理页的“本机经验”，选中这部已连接的手机，开启自动归纳。允许手机连接与允许它取用本机经验是两次决定。同一时间只绑定一部手机，改选后原手机失去这项权限。重启后需要重新授权。
2. 提交一个需要操作页面的只读委托。任务完成后回看“本机经验”。例如在长目录查到链接、滚动后打开并读回内容，能提炼出一种查找顺序。只读一段正文、操作未确认、任务失败或发生写入时，不应为了填满列表而生成记录。
3. 同一来源的相近任务有机会获得方法提示。提示不能给出先前的答案、点击坐标和批准，也不会代替本次界面观察。用户自己填写的“常用做法”仍按上文的草稿流程处理。
4. 暂停时保留已有方法，停止归纳和取用。只有确定要清空本机方法时才选“删除已学经验”。删除后保持关闭。再次启用需要明确授权，之后可以依据新任务重新学习。

### 想看电脑真的滚动和点击

双击 `停止光语者.cmd`，再打开 `首次设置光语者.cmd`。这个入口也用于更换起始页。已配置的本机版在询问 `.env` 时回车即可保留原引用。网址填 `https://developer.mozilla.org/en-US/docs/Web/API`。模型和端口可回车保留，浏览器模式直接回车即可使用可见模式；只有明确输入 `headless` 才选择无窗口模式。重新启动并完成同机配对。保留“只查看”，交给模型以下委托。

> 从当前目录找到 Web Storage API，点进它的介绍页，告诉我页面列出了哪些接口，以及哪个属性用于会话级存储。只依据实际打开的页面回答，并附上来源。

观察电脑有没有进入子页。页面滚动、看到同名文字或模型说“找到了”都不足以证明已到达。核对结果时可打开[目标页](https://developer.mozilla.org/en-US/docs/Web/API/Web_Storage_API)作对照。模型会自己选动作，每次次序可能不同。设置会保存起始页和允许访问的来源。演示结束后停止服务，按上述步骤改回 `https://www.louvre.fr/en/visit`，保留 `visible`。不要在演示过程中换网址或账户。

### 在实体手机上演练

已配置好的无障碍优化版和多环境版都提供以下两种启动方式。先停止正在使用的版本，选其中一种启动即可。

| 你想做什么 | 在展机上怎么做 |
| --- | --- |
| 先在一台电脑上试用 | 运行“启动光语者”，在管理页的“设备”中打开本机体验 |
| 从 iPhone 连接展机 | 运行“启动公网手机”，等入口连通，再从本机管理页生成一次性二维码。用手机扫码申请，电脑端核对并批准 |
| 结束演示或更换体验者 | 先在电脑上撤销原设备。需要关闭公网时运行“停止公网手机”。关闭网页标签不等于撤销设备 |

仅打开公共网址不能代替配对。离线时页面提示展机未连接。展机和公网连接都要保持运行，手机才能控制这次会话。收到网络中断提示时，先核实电脑上的结果，尤其不要重复提交。

iPhone 无需安装光语者 App。用 Safari 打开管理页给出的完整 HTTPS 配对链接，保持网页在前台。使用公网入口时手机可以走移动网络。局域网入口需要同一受控网络。本机的 `127.0.0.1` 地址只能在电脑上打开。

### 选择适合自己的操作方式

- **不方便扫码**　电脑管理页生成连接码后，选“复制完整地址”。如果浏览器不允许直接复制，可选“显示地址供手动复制”，按 Ctrl+C。只在自己的可信设备间传递一次性链接。核对申请中的手机名称和申请时间，再在电脑上允许这台手机。只输入电脑上的短码无法登录。
- **用旁白读屏**　配对后展开“设置”，在“反馈方式”中选“读屏朗读”。这样由系统读屏软件读出页面更新，避免与应用语音同时说话。已开启 iPhone 旁白时，用单指左右轻扫切换项目，轻点两下操作所选项目。可参考 [Apple 旁白手势说明](https://support.apple.com/zh-cn/guide/iphone/iph3e2e2281/ios)。
- **希望由光语者朗读**　选择“应用朗读”。想说话时，点按说话按钮，先确认音频去向再允许麦克风。只想听结果时也能用文字提问，无需为此开启麦克风。
- **不方便开口或听声音**　展开“文字输入”填写任务，按“发送文字”。如果不希望应用发声，选择“只显示文字”。在答复后可用“键盘输入”继续追问。

核对通知时，先听清收件人、正文和刚才的修改。有误可选“修改内容”，不想发送选“不发送”。读到按钮、重听正文和暂停播报都不会替你批准。需要发送时，先确认当前页面仍是想发送的版本，再操作“确认发送”。

**重听与继续分开。** 在已有任务结果或当前有效的按键确认单上，单独说“重听”或“再念一遍”。转写完成后由本机匹配，重播不创建新委托，也不批准任何操作。说“重听，改到明天”属于新要求。工作中只想了解进度可以点“听进度”。开口可能打断执行，若页面提示已暂停，需明确选择“继续任务”。实际 iPhone 收音和扬声器效果待在设备上单独复验。

在具备[手机连接向导](scripts/phone-access/README.md)的版本中，选择展机私有网卡和对应的受信证书，电脑与手机连接同一受控网络。手机扫描管理页生成的一次性二维码，电脑确认。回环入口只供本机，不能把 `127.0.0.1` 发给手机。没有可信证书时使用同机入口，不忽略证书错误。

先告知语音识别服务和音频去向，再由用户启用麦克风。先试带麦耳机，再试外放、读屏和旁人说话。请操作者不看电脑，听到一半打断、追问其中一项、要求重听或暂停。核对手机停止朗读和电脑确认暂停两个时刻。不能稳定判别回答时，保留可读屏确认键，关闭免手持批准。

### 邮件和日历

使用已包含多账户查证修复的版本，并准备好 Roundcube 与 GreenMail 的[隔离邮件环境](scripts/mail-lab/README.md)。需要模型时选择 `smart-start.cmd`，由操作者登录本轮合成账号。缺少演练资源或查证条件时只演练查看或草稿。请勿使用真实联系人。

开始前选定授权范围。选“只查看”时，可以听通知、改为只听下午的安排、追问出处。要演练回复与发送，请另在允许提交的任务中选择“提交前问我”。一句“替我回复”不能扩大已有权限。

在实际确认单上核对收件人和正文。要求原样输入时用引号标清正文范围。改口后核对新内容，再分别演练拒绝和明确按键批准。拒绝时检查没有投递，批准时检查仅最新目标收到一封且内容符合要求。把草稿与原意的差异、实际批准方式、独立收件查证分别记下。免手持批准须另行验收。

日历作为下一项跨应用演练。只在实际版本已接入并验证后演示，详见[展台安排](docs/roadmap.md#展台按体验组织)。

## 2. 开发与联调

以下命令供开发人员在 Windows PowerShell 中使用。从源码仓库根目录开始，先按 `package.json` 安装依赖并构建，使用 Node 24。便携包使用者只需阅读第 1 节。

```powershell
$productRoot = (Get-Location).Path
Set-Location $productRoot
$env:NODE_USE_ENV_PROXY = '1'
& .\scripts\start.ps1 --check
```

展览预检只检查环境，不请求模型或操作邮箱。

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

选择明确允许的起始网页和来源。两者留空时 Host 只启动用户入口。`--visible` 让隔离浏览器可见，`--open` 用于打开管理页。默认只监听本机，手机访问按下方 `lan-https` 示例配置。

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

使用电脑本机 `/manage` 管理配对。局域网模式下只把 HTTPS 手机链接交给手机，配对批准仍在独立的本机管理口完成。请以启动器实际输出为准。

没有 API 密钥时仍可启动入口和检查配对，但不能声称已完成真实模型任务；`/api/health` 的 `modelConfigured` 必须为 `true` 才可进行模型联调。

手机跨局域网访问必须显式选择 `lan-https`，提供绑定到私有网卡的地址、与 origin 匹配的证书和私钥；不使用 `0.0.0.0`，不把 HTTP loopback 页面冒充为手机安全入口：

```powershell
& .\scripts\start.ps1 --env-file $envFile --phone-mode lan-https `
  --bind-host '<展机私有 IPv4>' --phone-origin 'https://<展机主机名>:4780' `
  --tls-cert '<证书 PEM 路径>' --tls-key '<私钥 PEM 路径>'
```

### 公网手机入口（运维预置后）

公网模式必须显式使用产品包内的 `config/public-phone.json`。当前入口为 `https://47.108.197.221/lightspeaker-phone/`，Nginx 先剥掉固定前缀，再转服务器回环 `127.0.0.1:18793`；展机只绑定本机 phone listener，并由受限 SSH key 建立 `-R` 反向连接。不要把 `127.0.0.1:4780`、SSH 私钥或 known_hosts 发给手机。

双击 `scripts/public-phone/public-phone.cmd` 后，启动器会启动显式 `public-reverse` Host、打开隔离管理页、等待管理 listener 确认，再以前台建立隧道。管理页生成带一次性连接码的完整 HTTPS 地址；批准仍只在本机管理页完成。启动器随后用系统证书校验公网页面，不忽略 TLS 错误。按 Ctrl+C 关闭本次隧道，Host 和浏览器不被强杀；手机断线后不会自动重发旧操作。

`public-phone.cmd -CheckOnly` 只检查配置、known_hosts、SSH identity 与路径，不启动 Host 或连接服务器。服务器公网 TLS 与 SSH upstream 端口是两个概念，最终值以运维交接的 `public-phone.json` 为准。

## 4. 正式入口能做什么

- 在便携包运行“首次设置光语者”选择执行环境。默认选 `edge`。选 `cua` 时，先打开要操作的 Windows 窗口，在电脑上选择并授权本次目标。选 `e2b` 时，需要配置云服务密钥和可用的桌面模板，使用会产生用量。环境缺失时应检查配置，不会自动切到其他环境执行。
- 三种环境共用 `observe` 与 `act`。模型拿到当前环境的动作和参数。网页可以读正文和控件，Windows 可以使用授权窗口的截图与局部坐标，云电脑以独立桌面截图为准。选择一种环境不会同时授予另外两种访问权限。

**Windows 坐标操作。** 要让智能体在没有可识别控件的位置按画面点击，选中可见窗口后点“授权此窗口和坐标操作”。只点“仅授权窗口”时不会额外授予纯坐标操作。授权绑定具体窗口，本次结束后不复用。演示时先选空白文档，保持目标在前台，不要同时移动鼠标。换了窗口或画面被遮挡时，重新查看界面再继续。界面上已经有输入但系统报告尚未核实，先查看原文，不重复输入。

**云桌面。** 启动前检查模板是否安装了所选软件。准备好办公软件的模板可以把 `e2bInitialApplication` 设为 `libreoffice-writer`，首次观察前由主机打开应用。云端图形操作可以输入草稿、滚动、移动指针、使用支持的按键与切换应用。云桌面的鼠标点击还需要宿主提供针对当前画面的授权机制，默认便携入口没有这项能力。云上输入成功不代表生成了可下载文件。用完后停止服务以释放资源。

- 普通查询按需使用 `observe / act`。模型负责选择操作和说明网页内容，结果附带来源。当前源码仍有只读事实匹配逻辑，后续简化方向见[交互规则](docs/interaction.md#6-哪些时候能结束)。
- Review 根据授权与实际后果放行、补证或等待用户决定。只有 Execution 能派发输入。每步保留回执，关键提交根据实际证据另行查证。点击成功不能单独证明业务已经生效。
- 用户暂停、改口或撤权时先阻止未发动作。普通澄清回答只补充信息，不能代替批准。重听、修改、拒绝和批准关联当前确认单，内容变化后原决定失效。

## 5. 隔离邮件联调

便携版的常规启动方式默认关闭提交权限。要演练发送确认，请在隔离环境按下文使用 `--allow-commit` 启动主机，并在手机上为本次任务选“提交前问我”。两项设置仅授予申请提交的权限。只有智能体提出发送操作、系统能确认当前页面的发送对象和必要内容时，手机才会出现确认单。填写完草稿就结束的任务没有进入审批流程。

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

若手工联调，须把同一轮合成密码和对应的 IMAP 端口、账号范围显式传给 Host。另开的 PowerShell 不会继承前一个终端设置的进程环境。优先使用上面的智能演练入口。复位前保存脱敏计数与状态，分别核对允许和禁止投递的收件箱。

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

**如何记录结论。** 历史上“零投递”也曾来自模型停在普通澄清。判定用户拒绝时，要能定位真实确认单和拒绝决定，再查派发次数及各收件箱增量。判定批准成功时，将明确的用户要求、批准时的界面、实际收件内容分开比较。如果原样正文不同，应先指出差异，不能靠删除标点通过验收。

历次结果和性能口径集中保存在[第 6 节](docs/roadmap.md#6-怎么证明效果)与[当前接续记录](docs/roadmap.md#当前接续记录)。排查时从实际回执和手机状态定位等待原因，不把模型的澄清、文本“同意”或脚本超时当成批准或拒绝。

实时查看状态：

```powershell
Invoke-RestMethod http://127.0.0.1:4780/api/health
```

在 Host 终端按 `Ctrl+C` 可结束该进程。手机上的暂停、取消与退出是不同操作。暂停或取消未收到执行器确认时，界面必须提示“尚未确认”。如果动作可能已经发出，只核查结果，不自动重试。

## 7. 当前能力边界

本机浏览器和隔离邮箱可以分别做协议、启动、拒绝、批准和查证测试；真实手机的麦克风、全双工外放、语音批准和展厅网络仍要在实机上单独记录。没有实机证据的项目标为“待真机”，不列为现场通过。跨站查询应更换真实目标并记录来源，不把邮箱演示脚本或固定答案当作通用性证据。
