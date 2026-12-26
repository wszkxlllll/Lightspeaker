param(
  [string]$OutputRoot = 'E:\Lightspeaker-Preview',
  [string]$VersionLabel = '',
  [Parameter(Mandatory = $true)][string]$NodeRuntime,
  [string]$SourceCommit = '',
  [string]$DistRoot = '',
  [string]$CuaRuntimeRoot = '',
  [string]$E2bRuntimeRoot = '',
  [string]$DemoAssetsRoot = '',
  [switch]$EnableDailyPublicWeb,
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'package-preview-public-phone.ps1')
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$nodePath = (Resolve-Path -LiteralPath $NodeRuntime).Path
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw "Node runtime not found: $NodeRuntime" }
New-Item -ItemType Directory -Force -Path $OutputRoot | Out-Null
$version = if ($VersionLabel) { $VersionLabel } else { "preview-$(Get-Date -Format 'yyyyMMdd-HHmmss')" }
$target = Join-Path (Resolve-Path -LiteralPath $OutputRoot).Path $version
if (Test-Path -LiteralPath $target) { throw "Refusing to overwrite existing preview directory: $target" }
$nodeVersion = (& $nodePath --version).Trim()
if ($nodeVersion -notmatch '^v24\.') { throw "Portable package requires Node 24, found $nodeVersion" }
$distSource = if ($DistRoot) { [IO.Path]::GetFullPath($DistRoot) } else { Join-Path $repoRoot 'dist' }

$oldProxy = $env:NODE_USE_ENV_PROXY
try {
  $env:NODE_USE_ENV_PROXY = if ($oldProxy) { $oldProxy } else { '1' }
  if (-not $SkipBuild) {
    $buildArguments = @('-p', (Join-Path $repoRoot 'tsconfig.json'))
    if ($DistRoot) { $buildArguments += @('--outDir', $distSource) }
    & $nodePath (Join-Path $repoRoot 'node_modules/typescript/bin/tsc') @buildArguments
    if ($LASTEXITCODE -ne 0) { throw "TypeScript build failed; use -SkipBuild only for a clearly marked design preview" }
  }
} finally {
  if ($null -eq $oldProxy) { Remove-Item Env:NODE_USE_ENV_PROXY -ErrorAction SilentlyContinue } else { $env:NODE_USE_ENV_PROXY = $oldProxy }
}

New-Item -ItemType Directory -Force -Path $target, (Join-Path $target 'runtime/node'), (Join-Path $target 'runtime/optional'), (Join-Path $target 'scripts'), (Join-Path $target 'config'), (Join-Path $target 'data'), (Join-Path $target 'run') | Out-Null
Copy-Item -LiteralPath $nodePath -Destination (Join-Path $target 'runtime/node/node.exe')

function Copy-OptionalRuntime([string]$source, [string]$name) {
  if (-not $source) { return $false }
  $resolved = (Resolve-Path -LiteralPath $source -ErrorAction Stop).Path
  if (-not (Test-Path -LiteralPath $resolved -PathType Container)) { throw "Optional $name runtime root is not a directory: $source" }
  $secretFiles = @(Get-ChildItem -LiteralPath $resolved -Recurse -Force -File -ErrorAction Stop |
    Where-Object { $_.Name -match '^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|secret))$' })
  if ($secretFiles.Count -gt 0) { throw "Optional $name runtime root contains a secret/config file; refusing to package: $($secretFiles[0].FullName)" }
  $destination = Join-Path $target (Join-Path 'runtime/optional' $name)
  New-Item -ItemType Directory -Force -Path $destination | Out-Null
  # LiteralPath does not expand wildcards. Enumerate exact children first so
  # package roots with spaces and native driver files are copied completely.
  $children = @(Get-ChildItem -LiteralPath $resolved -Force)
  $copyRoot = $destination
  if ([IO.Path]::GetFileName($resolved).ToLowerInvariant() -eq 'node_modules') {
    $copyRoot = Join-Path $destination 'node_modules'
    New-Item -ItemType Directory -Force -Path $copyRoot | Out-Null
  }
  foreach ($child in $children) {
    Copy-Item -LiteralPath $child.FullName -Destination $copyRoot -Recurse -Force
  }
  return $true
}
$cuaRuntimeCopied = Copy-OptionalRuntime $CuaRuntimeRoot 'cua'
$e2bRuntimeCopied = Copy-OptionalRuntime $E2bRuntimeRoot 'e2b'

if ($cuaRuntimeCopied) {
  $cuaDriverCandidates = @(
    (Join-Path $target 'runtime/optional/cua/cua-driver.exe'),
    (Join-Path $target 'runtime/optional/cua/bin/cua-driver.exe')
  )
  $cuaSdkCandidates = @(
    (Join-Path $target 'runtime/optional/cua/dist/index.js'),
    (Join-Path $target 'runtime/optional/cua/node_modules/@trycua/cua-driver/dist/index.js')
  )
  if (-not ($cuaDriverCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })) {
    throw 'CUA runtime must include the matching Windows bin/cua-driver.exe; refusing to publish an incomplete optional backend'
  }
  if (-not ($cuaSdkCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })) {
    throw 'CUA runtime must include the matching @trycua/cua-driver SDK entrypoint; refusing to publish an incomplete optional backend'
  }
}
if ($e2bRuntimeCopied) {
  # @e2b/desktop imports the e2b client at runtime.  A single package folder
  # is not enough; require the complete node_modules closure so a portable
  # package cannot claim E2B support and fail only after the first request.
  $e2bDesktopPackage = Join-Path $target 'runtime/optional/e2b/node_modules/@e2b/desktop/package.json'
  $e2bClientPackage = Join-Path $target 'runtime/optional/e2b/node_modules/e2b/package.json'
  $e2bDesktopEntry = Join-Path $target 'runtime/optional/e2b/node_modules/@e2b/desktop/dist/index.js'
  if (-not (Test-Path -LiteralPath $e2bDesktopPackage -PathType Leaf) -or
      -not (Test-Path -LiteralPath $e2bClientPackage -PathType Leaf) -or
      -not (Test-Path -LiteralPath $e2bDesktopEntry -PathType Leaf)) {
    throw 'E2B runtime must be a complete node_modules root containing @e2b/desktop and its e2b dependency; refusing to publish an incomplete optional backend'
  }
}

if (-not (Test-Path -LiteralPath $distSource)) { throw 'dist directory is missing' }
$runtimeDistSource = Join-Path $distSource 'src'
if (-not (Test-Path -LiteralPath $runtimeDistSource)) { throw 'dist/src production output is missing' }
Get-ChildItem -LiteralPath $runtimeDistSource -Recurse -File -Filter '*.js' |
  Where-Object { $_.FullName -notmatch '[\\/]__tests__[\\/]' -and $_.Name -notlike '*.test.js' } |
  ForEach-Object {
  $relative = $_.FullName.Substring($distSource.Length).TrimStart('\','/')
  $destination = Join-Path $target (Join-Path 'dist' $relative)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
  Copy-Item -LiteralPath $_.FullName -Destination $destination
}
$webSource = Join-Path $repoRoot 'web'
$webTestFiles = @(Get-ChildItem -LiteralPath $webSource -Recurse -File |
  Where-Object {
    $_.FullName -match '[\\/](?:__tests__|tests?)[\\/]' -or
    $_.Name -match '(^|[._-])(test|spec)(\.[^.]+)?\.(?:js|mjs|cjs|ts)$'
  })
if ($webTestFiles.Count -gt 0) {
  throw "Portable package contains web test files; refusing to include: $($webTestFiles.FullName -join ', ')"
}
Copy-Item -LiteralPath $webSource -Destination (Join-Path $target 'web') -Recurse
$demoGuideSource = Join-Path $repoRoot 'docs/demo-tasks.md'
$demoGuideCopied = $false
if (Test-Path -LiteralPath $demoGuideSource -PathType Leaf) {
  $docsTarget = Join-Path $target 'docs'
  New-Item -ItemType Directory -Force -Path $docsTarget | Out-Null
  Copy-Item -LiteralPath $demoGuideSource -Destination (Join-Path $docsTarget 'demo-tasks.md')
  $demoGuideCopied = $true
}
$cloudGuideSource = Join-Path $repoRoot 'docs/cloud-e2b-acceptance.md'
$cloudGuideCopied = $false
if (Test-Path -LiteralPath $cloudGuideSource -PathType Leaf) {
  $docsTarget = Join-Path $target 'docs'
  New-Item -ItemType Directory -Force -Path $docsTarget | Out-Null
  Copy-Item -LiteralPath $cloudGuideSource -Destination (Join-Path $docsTarget 'cloud-e2b-acceptance.md')
  $cloudGuideCopied = $true
}
$demoRelativePaths = @()
if ($DemoAssetsRoot) {
  $demoRoot = (Resolve-Path -LiteralPath $DemoAssetsRoot -ErrorAction Stop).Path
  if (-not (Test-Path -LiteralPath $demoRoot -PathType Container)) { throw "Demo assets root is not a directory: $DemoAssetsRoot" }
  $demoFiles = @(Get-ChildItem -LiteralPath $demoRoot -Recurse -File -Force)
  foreach ($demoFile in $demoFiles) {
    if ($demoFile.Name -match '(?i)(?:\.env|\.pem$|\.key$|secret|password|token)') {
      throw "Demo assets contain a secret-like file; refusing to package: $($demoFile.FullName)"
    }
    $relative = $demoFile.FullName.Substring($demoRoot.Length).TrimStart('\','/')
    $demoRelativePaths += $relative.Replace('\','/')
    $destination = Join-Path $target (Join-Path 'voice-demos' $relative)
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
    Copy-Item -LiteralPath $demoFile.FullName -Destination $destination
  }
}
$portableLaunchSource = Join-Path $repoRoot 'scripts/portable-launch.cjs'
$proxyEnvSource = Join-Path $repoRoot 'scripts/proxy-env.cjs'
$portableLaunchText = [IO.File]::ReadAllText($portableLaunchSource, [Text.Encoding]::UTF8)
$proxyEnvRequired = $portableLaunchText -match '(?m)["'']\./proxy-env\.cjs["'']'
if ($proxyEnvRequired -and -not (Test-Path -LiteralPath $proxyEnvSource -PathType Leaf)) {
  throw 'scripts/portable-launch.cjs requires scripts/proxy-env.cjs, but the helper is missing; refusing to publish an incomplete portable package'
}
Copy-Item -LiteralPath $portableLaunchSource -Destination (Join-Path $target 'scripts/portable-launch.cjs')
if (Test-Path -LiteralPath $proxyEnvSource -PathType Leaf) {
  Copy-Item -LiteralPath $proxyEnvSource -Destination (Join-Path $target 'scripts/proxy-env.cjs')
}
Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts/run-host.cjs') -Destination (Join-Path $target 'scripts/run-host.cjs')
Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts/portable-stop-policy.cjs') -Destination (Join-Path $target 'scripts/portable-stop-policy.cjs')
Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts/portable-lifecycle-lock.cjs') -Destination (Join-Path $target 'scripts/portable-lifecycle-lock.cjs')
Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts/portable-launch-options.cjs') -Destination (Join-Path $target 'scripts/portable-launch-options.cjs')
Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts/portable-cua-picker.ps1') -Destination (Join-Path $target 'scripts/portable-cua-picker.ps1')
$phoneAccessSource = Join-Path $repoRoot 'scripts/phone-access'
if (Test-Path -LiteralPath $phoneAccessSource) {
  $phoneAccessTarget = Join-Path $target 'scripts/phone-access'
  New-Item -ItemType Directory -Force -Path $phoneAccessTarget | Out-Null
  foreach ($phoneFile in @('README.md', 'check.mjs', 'open-loopback.cmd', 'phone-wizard.cmd', 'phone-wizard.ps1')) {
    $source = Join-Path $phoneAccessSource $phoneFile
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $phoneAccessTarget $phoneFile) }
  }
}
$publicPhoneSource = Join-Path $repoRoot 'scripts/public-phone'
if (Test-Path -LiteralPath $publicPhoneSource) {
  $publicPhoneTarget = Join-Path $target 'scripts/public-phone'
  New-Item -ItemType Directory -Force -Path $publicPhoneTarget | Out-Null
  foreach ($publicPhoneFile in @('README.md', 'public-phone.cmd', 'public-phone.ps1', 'public-phone.example.json')) {
    $source = Join-Path $publicPhoneSource $publicPhoneFile
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $publicPhoneTarget $publicPhoneFile) }
  }
}
$mailPortableFiles = @(
  'e2e/mail-lab/mail-lab.mjs',
  'e2e/mail-lab/portable-drill.mjs',
  'e2e/mail-lab/browser-login-probe.mjs',
  'e2e/mail-lab/README.md',
  'scripts/mail-lab/PORTABLE-CONTENTS.txt',
  'scripts/mail-lab/mail-lab.ps1',
  'scripts/mail-lab/start.cmd',
  'scripts/mail-lab/reset.cmd',
  'scripts/mail-lab/stop.cmd',
  'scripts/mail-lab/health.cmd',
  'scripts/mail-lab/check.cmd',
  'scripts/mail-lab/smoke.cmd',
  'scripts/mail-lab/prepare.cmd',
  'scripts/mail-lab/drill.ps1',
  'scripts/mail-lab/drill-start.cmd',
  'scripts/mail-lab/drill-reset.cmd',
  'scripts/mail-lab/drill-restart.cmd',
  'scripts/mail-lab/drill-stop.cmd',
  'scripts/mail-lab/drill-health.cmd',
  'scripts/mail-lab/smart-start.cmd',
  'scripts/mail-lab/smart-reset.cmd',
  'scripts/mail-lab/smart-stop.cmd',
  'scripts/mail-lab/smart-health.cmd',
  'scripts/mail-lab/portable-entry.ps1',
  'scripts/mail-lab/README.md'
)
foreach ($relative in $mailPortableFiles) {
  $source = Join-Path $repoRoot ($relative -replace '/', '\')
  if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing portable mail-lab source: $relative" }
  $destination = Join-Path $target ($relative -replace '/', '\')
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
  Copy-Item -LiteralPath $source -Destination $destination
}
$activeMailLabRoot = 'E:\Lightspeaker-Acceptance-20261219\mail-lab'
$portableMailLabRoot = 'E:\Lightspeaker-Portable-MailLab'
$activeMailLabRootJs = $activeMailLabRoot.Replace('\', '\\')
$portableMailLabRootJs = $portableMailLabRoot.Replace('\', '\\')
foreach ($relative in @('scripts/mail-lab/mail-lab.ps1', 'scripts/mail-lab/drill.ps1', 'e2e/mail-lab/portable-drill.mjs')) {
  $destination = Join-Path $target ($relative -replace '/', '\')
  if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) { throw "Missing copied mail-lab entry: $relative" }
  $text = [IO.File]::ReadAllText($destination, [Text.Encoding]::UTF8)
  $rewritten = $text.Replace($activeMailLabRoot, $portableMailLabRoot).Replace($activeMailLabRootJs, $portableMailLabRootJs)
  if ($rewritten -ne $text) { [IO.File]::WriteAllText($destination, $rewritten, [Text.UTF8Encoding]::new($false)) }
}

$cmdTemplate = @"
@echo off
setlocal
chcp 65001 >nul
set "ROOT=%~dp0"
set "NODE=%ROOT%runtime\node\node.exe"
if not exist "%NODE%" (
  echo Missing portable Node24: %NODE%
  exit /b 1
)
"%NODE%" "%ROOT%scripts\portable-launch.cjs" {0} %*
exit /b %ERRORLEVEL%
"@
foreach ($commandName in @('setup','check','start','core','stop','restart')) {
  [IO.File]::WriteAllText((Join-Path $target "$commandName.cmd"), ($cmdTemplate -f $commandName), [Text.UTF8Encoding]::new($false))
}

$chineseCommandTemplate = @"
@echo off
setlocal
chcp 65001 >nul
set "ROOT=%~dp0"
call "%ROOT%{0}.cmd" %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" pause
exit /b %CODE%
"@
$chineseCommands = [ordered]@{
  '首次设置光语者.cmd' = 'setup'
  '启动光语者.cmd' = 'start'
  '检查光语者.cmd' = 'check'
  '核心自检光语者.cmd' = 'core'
  '停止光语者.cmd' = 'stop'
  '重开光语者.cmd' = 'restart'
}
foreach ($entry in $chineseCommands.GetEnumerator()) {
  [IO.File]::WriteAllText((Join-Path $target $entry.Key), ($chineseCommandTemplate -f $entry.Value), [Text.UTF8Encoding]::new($false))
}

$mailCommandTemplate = @"
@echo off
setlocal
chcp 65001 >nul
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"
"%PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\mail-lab\portable-entry.ps1" -MailCommand {0} %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" pause
exit /b %CODE%
"@
$mailCommands = [ordered]@{
  '启动隔离邮箱.cmd' = 'start'
  '启动智能隔离邮箱.cmd' = 'smart-start'
  '检查隔离邮箱.cmd' = 'health'
  '停止隔离邮箱.cmd' = 'stop'
}
foreach ($entry in $mailCommands.GetEnumerator()) {
  [IO.File]::WriteAllText((Join-Path $target $entry.Key), ($mailCommandTemplate -f $entry.Value), [Text.UTF8Encoding]::new($false))
}

if ($EnableDailyPublicWeb) {
  foreach ($commandName in @('start', 'restart')) {
    $commandPath = Join-Path $target "$commandName.cmd"
    $commandText = [IO.File]::ReadAllText($commandPath, [Text.Encoding]::UTF8)
    $dailyEntryEnv = 'chcp 65001 >nul' + [Environment]::NewLine + 'set "LIGHTSPEAKER_OPENAI_KEY_NAME=OPENAI_API_KEY3"' + [Environment]::NewLine + 'set "LIGHTSPEAKER_PUBLIC_WEB_DIRECT_FALLBACK=1"'
    $commandText = $commandText.Replace('chcp 65001 >nul', $dailyEntryEnv)
    [IO.File]::WriteAllText($commandPath, $commandText, [Text.UTF8Encoding]::new($false))
  }
  $publicPhoneScriptPath = Join-Path $target 'scripts/public-phone/public-phone.ps1'
  # Windows PowerShell 5.1 reads a BOM-less .ps1 as the system code page. Keep
  # the copied Chinese entry script UTF-8 with BOM after this text injection.
  Write-DailyPublicPhoneScript $publicPhoneScriptPath
}

$requiredFiles = @(
  'runtime/node/node.exe',
  'dist/src/host/main.js',
  'dist/src/task/standalone.js',
  'scripts/run-host.cjs',
  'scripts/portable-launch.cjs',
  'scripts/portable-stop-policy.cjs',
  'scripts/portable-lifecycle-lock.cjs',
  'scripts/portable-launch-options.cjs',
  'scripts/portable-cua-picker.ps1',
  'scripts/public-phone/public-phone.cmd',
  'scripts/public-phone/public-phone.ps1',
  'scripts/public-phone/public-phone.example.json',
  'web/index.html',
  'web/app.js',
  'web/manage.html',
  'web/manage.js',
  'web/styles.css',
  'web/mobile-feedback.js',
  'web/voice-confirmation.js',
  'web/mobile-feedback-presenter.js',
  'web/mobile-recap.js',
  'web/saved-methods.js',
  'web/result-handoff.js',
  'web/cloud-delivery.js',
  'setup.cmd',
  'start.cmd',
  'check.cmd',
  'core.cmd',
  'stop.cmd',
  'restart.cmd',
  '启动光语者.cmd',
  '首次设置光语者.cmd',
  '检查光语者.cmd',
  '停止光语者.cmd',
  '重开光语者.cmd',
  'scripts/mail-lab/portable-entry.ps1',
  '启动隔离邮箱.cmd',
  '启动智能隔离邮箱.cmd',
  '检查隔离邮箱.cmd',
  '停止隔离邮箱.cmd'
)
if ($demoGuideCopied) { $requiredFiles += 'docs/demo-tasks.md' }
if ($cloudGuideCopied) { $requiredFiles += 'docs/cloud-e2b-acceptance.md' }
foreach ($demoRelativePath in $demoRelativePaths) { $requiredFiles += "voice-demos/$demoRelativePath" }
if ($proxyEnvRequired) { $requiredFiles += 'scripts/proxy-env.cjs' }
foreach ($relative in $requiredFiles) {
  if (-not (Test-Path -LiteralPath (Join-Path $target ($relative -replace '/', '\')) -PathType Leaf)) {
    throw "Portable package is incomplete; missing $relative"
  }
}
if (Get-ChildItem -LiteralPath (Join-Path $target 'dist') -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '[\\/]__tests__[\\/]' -or $_.Name -like '*.test.js' }) {
  throw 'Portable package contains test JavaScript; refusing to include test fixtures or placeholder credentials'
}

$guide = @'
光语者 V2 电脑端便携包

直接使用：双击“启动光语者.cmd”。首次运行会进入设置：用文件选择框选择已有的 .env（输入 b），填写允许打开的起始网页和可选模型。浏览器模式默认 visible；只有在设置中明确输入 `headless` 或启动时使用 `start.cmd --headless` 才无窗口。设置只保存 .env 的路径，不复制、打印或写出 .env 内容和密钥。

常用入口：
1. “启动光语者.cmd”：用包内 Node 24 启动本机 Host；健康检查通过后用独立 Edge 用户资料打开电脑管理页。
   Job Object 无界面冷启动使用 `start.cmd --headless`；该选项只覆盖本轮浏览器模式并跳过管理页，不修改 config/user.json。停止仍使用 `stop.cmd`。
2. “首次设置光语者.cmd”：重新选择配置文件、起始网页、模型和本机端口。不要把真实账号或私钥放入包目录。
3. “检查光语者.cmd”：检查 Node 24、Edge、Host 文件、配置和健康状态。没有 Edge 只会给出提示；这不等于网页执行已通过。
4. “重开光语者.cmd”：只关闭并重新启动本包登记的 Host。
5. “停止光语者.cmd”：只关闭本包登记的 Host 和隔离管理页；已经发生的业务变化不会回滚。
6. “核心自检光语者.cmd”：运行不启动浏览器的任务/SQLite 核心自检。

电脑端默认只监听 127.0.0.1。打印出的 http://127.0.0.1:<端口>/phone 只能在这台电脑使用；真实 iPhone/Android 需另行用 scripts/phone-access/phone-wizard.cmd 配置用户自有 LAN HTTPS 证书。向导不会复制或打印私钥、安装证书、关闭 TLS 校验、改防火墙/路由器或打开公网入口。没有实体手机时只记录电脑端和协议证据，不把本机页面当成真机通过。

包内只包含 Node 24、编译后的 Host、web 页面和必要启动脚本，不需要 npm、源码仓库或全局 Node。页面的 app.js、manage.js、styles.css、mobile-feedback.js、mobile-feedback-presenter.js 以及 voice-confirmation.js 都随包提供；包内 Host 会按正式路由加载它们。

手机云文档短测需在手机页面选择 E2B 起始环境并开启云文档选项，再从产品页面下载 DOCX；`检查公网手机.cmd -RequireE2b` 只做外部配置和 optional runtime 预检，不启动 Host、SSH 或沙箱。验收步骤和增量发布边界见 `docs/cloud-e2b-acceptance.md`。

若包内有 `docs/demo-tasks.md` 和 `voice-demos`，它们只是离线展示任务与演示稿入口；请使用演示副本，不保存、不发送，不把演示材料当作真实业务验收。

本机 CUA 与 E2B 是可选后端。打包时可用 `-CuaRuntimeRoot` 复制包含匹配 `bin/cua-driver.exe`、SDK 和原生依赖的 CUA 运行树；`-E2bRuntimeRoot` 必须指向完整 `node_modules` 根（同时包含 `@e2b/desktop` 和它的 `e2b` 传递依赖），不能只传一个包目录。脚本会检查两者的入口和依赖，缺失时拒绝生成声称可用的包。参数留空不会伪造后端可用。E2B_API_KEY 只从操作者已有 .env 读取，不写入包、manifest、页面或日志。缺少对应运行树、目标授权或 E2B key 时，选择该后端会明确失败，绝不静默改回 Edge。

隔离邮箱不是电脑端默认依赖。包内只提供可选的 loopback mail-lab 控制脚本，不包含 Java、PHP、Roundcube、GreenMail、密码、邮箱状态或测试日志。请另行准备隔离目录；不要使用真实收件人。

隔离邮箱电脑入口（可选）：先把可信来源的 runtime/assets 复制到独立的 E:\Lightspeaker-Portable-MailLab\runtime\assets；不要使用正在运行的 E:\Lightspeaker-Acceptance-20261219\mail-lab，也不要复制它的 state、logs、evidence、密码或 .env。然后双击“启动隔离邮箱.cmd”，选择独立目录并输入本轮临时密码；它使用 Host 16890、SMTP 16725、IMAP 16743、Roundcube 16780，端口必须空闲且不会自动停止别的服务。浏览器手动打开输出的 Roundcube 地址，使用本轮合成账号；该入口默认不读模型、不提交任务、不填写表单、不发送邮件、不批准。

需要模型时才双击“启动智能隔离邮箱.cmd”，按提示选择获准的外部 .env。它只读取模型/可选语音字段，邮箱密码仍只在当前进程内；Review、Execution、Verifier 和用户按键确认仍是必要条件。任何时候可用“检查隔离邮箱.cmd”或“停止隔离邮箱.cmd”；没有本包 ownership 记录或路径/端口不匹配时，脚本会拒绝接管。

如启动失败，先双击“检查光语者.cmd”并保留窗口中的诊断，再检查 Edge 是否可用、端口是否被其他程序占用以及已保存的 .env 路径是否仍存在。不要把 .env 内容、配对码、会话令牌或证书私钥粘贴到聊天或日志中。
'@
[IO.File]::WriteAllText((Join-Path $target 'FIRST-USE.txt'), $guide, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText((Join-Path $target '本机体验说明.txt'), $guide, [Text.UTF8Encoding]::new($false))

$gitRoot = Join-Path $repoRoot '.git'
$hasGitMetadata = Test-Path -LiteralPath $gitRoot
if ($SourceCommit) {
  $commit = $SourceCommit.Trim()
} elseif ($hasGitMetadata) {
  $commit = (& git -C $repoRoot rev-parse HEAD).Trim()
} else {
  throw 'SourceCommit is required when packaging a git archive without .git metadata'
}
if ($commit -notmatch '^[0-9a-fA-F]{7,64}$') { throw "Invalid source commit: $commit" }
$dirty = if ($hasGitMetadata) { [bool]((& git -C $repoRoot status --porcelain) -join '') } else { $false }
$manifest = [ordered]@{
  product = 'Lightspeaker V2 portable preview'
  version = $version
  sourceCommit = $commit
  sourceDirty = $dirty
  nodeVersion = $nodeVersion
  buildVerified = (-not $SkipBuild)
  secretsCopied = $false
  npmRequiredAtRuntime = $false
  runtimePath = 'runtime/node/node.exe'
  portableHelpers = if ($proxyEnvRequired) { @('scripts/proxy-env.cjs') } else { @() }
  optionalRuntime = [ordered]@{ cua = $cuaRuntimeCopied; e2b = $e2bRuntimeCopied }
  firstUse = 'setup.cmd'
  start = 'start.cmd'
  stop = 'stop.cmd'
  restart = 'restart.cmd'
  check = 'check.cmd'
  chineseEntrypoints = @('启动光语者.cmd', '首次设置光语者.cmd', '检查光语者.cmd', '核心自检光语者.cmd', '停止光语者.cmd', '重开光语者.cmd')
  webAssets = @('index.html', 'app.js', 'manage.html', 'manage.js', 'styles.css', 'mobile-feedback.js', 'mobile-feedback-presenter.js', 'voice-confirmation.js', 'mobile-recap.js', 'saved-methods.js', 'result-handoff.js', 'cloud-delivery.js')
  demoGuide = if ($demoGuideCopied) { 'docs/demo-tasks.md' } else { $null }
  cloudDocumentGuide = if ($cloudGuideCopied) { 'docs/cloud-e2b-acceptance.md' } else { $null }
  voiceDemoAssets = $demoRelativePaths
  publicWebDirectFallback = [bool]$EnableDailyPublicWeb
  compiledEntries = @('dist/src/host/main.js', 'dist/src/task/standalone.js')
  mailEntrypoints = @('启动隔离邮箱.cmd', '启动智能隔离邮箱.cmd', '检查隔离邮箱.cmd', '停止隔离邮箱.cmd')
  mailLabRequiresExternalAssets = $true
  optionalBackendsRequireOperatorSetup = $true
  generatedAt = (Get-Date).ToUniversalTime().ToString('o')
}
[IO.File]::WriteAllText((Join-Path $target 'PACKAGE-MANIFEST.json'), ($manifest | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
Write-Output "PREVIEW_PACKAGE=$target"
Write-Output "PREVIEW_NODE=$nodeVersion"
Write-Output "PREVIEW_BUILD_VERIFIED=$(-not $SkipBuild)"
