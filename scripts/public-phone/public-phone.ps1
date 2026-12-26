[CmdletBinding()]
param(
  [string]$ConfigFile,
  [switch]$CheckOnly,
  [switch]$NoStart,
  [switch]$Stop,
  [switch]$RequireE2b
)

$ErrorActionPreference = 'Stop'
$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$productDirectory = Split-Path -Parent (Split-Path -Parent $scriptDirectory)
if ([string]::IsNullOrWhiteSpace($ConfigFile)) {
  $ConfigFile = Join-Path $productDirectory 'config\public-phone.json'
}
$configPath = [System.IO.Path]::GetFullPath($ConfigFile)
$portableNode = Join-Path $productDirectory 'runtime\node\node.exe'
$portableLauncher = Join-Path $productDirectory 'scripts\portable-launch.cjs'
function Invoke-Portable([string[]]$arguments) {
  & $portableNode $portableLauncher @arguments
  if ($LASTEXITCODE -ne 0) { throw "便携 Host 命令失败（代码 $LASTEXITCODE）：$($arguments -join ' ')" }
}

function Get-PublicPhoneStopEventName {
  $sid = try { [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { "$env:USERDOMAIN\\$env:USERNAME" }
  $scope = "{0}|{1}" -f ([System.IO.Path]::GetFullPath($productDirectory).TrimEnd('\\').ToLowerInvariant()), $sid
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($scope)
    $hash = $sha.ComputeHash($bytes)
  } finally {
    $sha.Dispose()
  }
  $hex = [System.BitConverter]::ToString($hash).Replace('-', '')
  return "Local\Lightspeaker.PublicPhone.Stop.$hex"
}

function Open-PublicPhoneStopEvent([switch]$ExistingOnly) {
  $name = Get-PublicPhoneStopEventName
  if ($ExistingOnly) {
    try { return [System.Threading.EventWaitHandle]::OpenExisting($name) }
    catch [System.Threading.WaitHandleCannotBeOpenedException] { return $null }
  }
  $createdNew = $false
  $stopEvent = [System.Threading.EventWaitHandle]::new($false, [System.Threading.EventResetMode]::ManualReset, $name, [ref]$createdNew)
  if (-not $createdNew) {
    $stopEvent.Dispose()
    throw '本包公网启动脚本已经在运行；未接管或停止现有 SSH 隧道。'
  }
  return $stopEvent
}

function Quote-WindowsProcessArgument([string]$value) {
  if ($null -eq $value -or $value.Length -eq 0) { return '""' }
  # Start-Process joins an ArgumentList array without quoting its elements.
  # Use the CommandLineToArgvW escaping rules so paths containing spaces (or a
  # trailing backslash) remain one SSH argument on Windows PowerShell 5.1.
  $escaped = $value -replace '(\\*)"', '$1$1\\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

# Stopping the package is a local ownership operation.  It must remain
# available even when the public SSH identity has expired or the server-side
# public-phone.json has not been mounted on this machine.
if ($Stop) {
  $stopEvent = Open-PublicPhoneStopEvent -ExistingOnly
  $notifiedLauncher = $false
  if ($stopEvent) {
    try {
      $stopEvent.Set() | Out-Null
      $notifiedLauncher = $true
    } finally {
      $stopEvent.Dispose()
    }
  }
  if (-not (Test-Path -LiteralPath $portableNode -PathType Leaf)) { throw "缺少便携 Node24：$portableNode" }
  if (-not (Test-Path -LiteralPath $portableLauncher -PathType Leaf)) { throw "缺少便携启动器：$portableLauncher" }
  Invoke-Portable @('stop')
  if ($notifiedLauncher) {
    Write-Host '已通知本包公网启动脚本关闭 SSH 反向隧道。'
  } else {
    Write-Host '未找到本包正在运行的公网启动脚本；未关闭未知 SSH 进程。'
  }
  Write-Host '已请求本包 Host 优雅停止；未强杀未知进程。'
  exit 0
}

$publicPhoneStopEvent = if (-not $CheckOnly) { Open-PublicPhoneStopEvent } else { $null }
$hostStartRequested = -not $NoStart
$sshProcess = $null

if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
  throw "缺少公网手机配置文件：$configPath。请让运维把已核验的 public-phone.json 放入产品 config 目录；不要在命令行拼接 SSH 凭据。"
}

$config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
$portableConfig = Join-Path $productDirectory 'config\user.json'
if (-not (Test-Path -LiteralPath $portableConfig -PathType Leaf)) { throw ("缺少便携 Host 配置：{0}；请先运行 setup.cmd 选择后端和 CUA 窗口。" -f $portableConfig) }
try {
  $userConfig = Get-Content -LiteralPath $portableConfig -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
  throw "便携 Host 配置不是有效的 UTF-8 JSON：$portableConfig"
}
$userBackendExplicit = $null -ne $userConfig.backend -and -not [string]::IsNullOrWhiteSpace([string]$userConfig.backend)
$userBackend = if ($userBackendExplicit) { [string]$userConfig.backend.Trim().ToLowerInvariant() } else { 'edge' }
if ($userBackend -notin @('edge', 'cua', 'e2b')) { throw "便携 Host 配置 backend 无效：$userBackend。请先运行 setup.cmd 选择 edge、cua 或 e2b。" }

function RequiredString([string]$name) {
  $value = [string]$config.$name
  if ([string]::IsNullOrWhiteSpace($value)) { throw "公网手机配置缺少 $name。" }
  return $value.Trim()
}
function RequiredPort([string]$name) {
  $value = 0
  if (-not [int]::TryParse([string]$config.$name, [ref]$value) -or $value -lt 1 -or $value -gt 65535) { throw "公网手机配置 $name 必须是 1–65535 的端口。" }
  return $value
}

$server = RequiredString 'server'
$user = RequiredString 'user'
$remotePort = RequiredPort 'remotePort'
$localPort = RequiredPort 'localPort'
$publicOrigin = RequiredString 'publicOrigin'
$identityValue = RequiredString 'identityFile'
$knownHostsValue = RequiredString 'knownHostsFile'
$envFileValue = if ($null -eq $config.envFile) { '' } else { [string]$config.envFile.Trim() }
$publicBackendExplicit = $null -ne $config.backend -and -not [string]::IsNullOrWhiteSpace([string]$config.backend)
$backend = if ($publicBackendExplicit) { [string]$config.backend.Trim().ToLowerInvariant() } else { $userBackend }
$backendSource = if ($publicBackendExplicit) { 'config/public-phone.json（显式覆盖）' } elseif ($userBackendExplicit) { 'config/user.json（继承）' } else { 'config/user.json（旧配置缺省 edge）' }
if ($backend -notin @('edge', 'cua', 'e2b')) { throw 'backend 只能选择 edge、cua 或 e2b。' }

function ResolveProductPath([string]$value) {
  if ([System.IO.Path]::IsPathRooted($value)) { return [System.IO.Path]::GetFullPath($value) }
  return [System.IO.Path]::GetFullPath((Join-Path $productDirectory $value))
}

function Test-ExternalEnvValueConfigured([string]$file, [string]$name) {
  if (-not [string]::IsNullOrWhiteSpace($file)) {
    $candidate = ResolveProductPath $file
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      $escapedName = [regex]::Escape($name)
      foreach ($line in @(Get-Content -LiteralPath $candidate -Encoding UTF8)) {
        if ($line -notmatch "^\s*(?:export\s+)?$escapedName\s*=\s*(.*?)\s*$") { continue }
        $value = [string]$Matches[1].Trim()
        if (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'"))) {
          if ($value.Length -gt 1) { $value = $value.Substring(1, $value.Length - 2) } else { $value = '' }
        }
        if (-not [string]::IsNullOrWhiteSpace($value)) { return $true }
      }
    }
  }
  # Host config uses the selected env file first and the inherited process
  # environment second. Keep this preflight on the same two sources without
  # ever printing the value.
  return -not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($name, 'Process'))
}

function Get-E2bReadiness {
  $e2bRoot = Join-Path $productDirectory 'runtime\optional\e2b'
  $moduleEntry = @(
    (Join-Path $e2bRoot 'node_modules\@e2b\desktop\dist\index.js'),
    (Join-Path $e2bRoot 'dist\index.js'),
    (Join-Path $e2bRoot 'index.js')
  ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  $desktopPackage = Join-Path $e2bRoot 'node_modules\@e2b\desktop\package.json'
  $sdkPackage = Join-Path $e2bRoot 'node_modules\e2b\package.json'
  [pscustomobject]@{
    runtimeComplete = ($null -ne $moduleEntry -and (Test-Path -LiteralPath $desktopPackage -PathType Leaf) -and (Test-Path -LiteralPath $sdkPackage -PathType Leaf))
    apiKeyConfigured = (Test-ExternalEnvValueConfigured $envFileValue 'E2B_API_KEY')
    # portable-launch reads this existing user config value and forwards it as
    # --e2b-template. The public-phone config is intentionally not a second
    # template source.
    templateConfigured = ((-not [string]::IsNullOrWhiteSpace([string]$userConfig.e2bTemplate)) -or (Test-ExternalEnvValueConfigured $envFileValue 'LIGHTSPEAKER_E2B_TEMPLATE'))
  }
}

function Get-E2bMissing([object]$readiness, [switch]$TemplateRequired) {
  $missing = @()
  if (-not $readiness.runtimeComplete) { $missing += '包内 E2B Desktop 与 e2b 运行树' }
  if (-not $readiness.apiKeyConfigured) { $missing += '外部 env 的 E2B_API_KEY' }
  if ($TemplateRequired -and -not $readiness.templateConfigured) { $missing += '外部配置中的 E2B prepared template' }
  return $missing
}

$e2bRequired = $RequireE2b -or ($backend -eq 'e2b')
$e2bReadiness = Get-E2bReadiness
$e2bMissing = @(Get-E2bMissing $e2bReadiness -TemplateRequired:$e2bRequired)
if ($e2bMissing.Count -gt 0 -and $e2bRequired) {
  throw "E2B 配置/运行能力不完整：$($e2bMissing -join '、')。未启动 Host，也未建立 SSH 隧道或创建沙箱。"
}
if ($e2bMissing.Count -gt 0 -and ($e2bReadiness.apiKeyConfigured -or $e2bReadiness.templateConfigured)) {
  Write-Host "E2B 可选能力尚未就绪：$($e2bMissing -join '、')；本次不静默改回其他后端。"
}

if ($server -notmatch '^[A-Za-z0-9.-]+$') { throw 'server 只能包含 DNS 主机名字符。' }
if ($user -notmatch '^[A-Za-z0-9._-]+$') { throw 'user 只能包含 SSH 用户名字符。' }
if ($remotePort -eq $localPort) { throw 'remotePort 与 localPort 必须分开；前者是服务器回环 upstream，后者是 Host 手机 listener。' }

try {
  $origin = [Uri]$publicOrigin
  if ($origin.Scheme -ne 'https' -or [string]::IsNullOrEmpty($origin.Host) -or $origin.UserInfo -or $origin.Query -or $origin.Fragment) { throw '必须是没有凭据、查询或片段的 HTTPS 地址。' }
  if ($origin.AbsolutePath -ne '/') {
    $segments = $origin.AbsolutePath.Split('/')
    $hasTraversal = @($segments | Where-Object { $_ -eq '.' -or $_ -eq '..' }).Count -gt 0
    if ($origin.AbsolutePath -match '[\\]' -or $origin.AbsolutePath.Contains('//') -or $origin.AbsolutePath.Contains('%') -or $hasTraversal) { throw '路径前缀必须是固定、已解码且无遍历的值。' }
  }
} catch {
  throw "publicOrigin 无效：$($_.Exception.Message)"
}

$identity = ResolveProductPath $identityValue
$knownHosts = ResolveProductPath $knownHostsValue
if (-not (Test-Path -LiteralPath $identity -PathType Leaf)) { throw "找不到 SSH identity file：$identity" }
if (-not (Test-Path -LiteralPath $knownHosts -PathType Leaf)) { throw "找不到已核验的 known_hosts 文件：$knownHosts；拒绝关闭主机密钥校验。" }
$identityItem = Get-Item -LiteralPath $identity
if ($identityItem.Length -le 0 -or $identityItem.Length -gt 1MB) { throw 'SSH identity file 必须是非空且不超过 1 MiB 的普通文件。' }

$ssh = Get-Command ssh.exe -ErrorAction SilentlyContinue
if (-not $ssh) { throw '找不到 OpenSSH ssh.exe；请安装 Windows OpenSSH Client。' }

$managementPort = $localPort + 1
if ($managementPort -gt 65535) { throw 'localPort 必须小于 65535，以便保留本机管理 listener。' }

if (-not (Test-Path -LiteralPath $portableNode -PathType Leaf)) { throw "缺少便携 Node24：$portableNode" }
if (-not (Test-Path -LiteralPath $portableLauncher -PathType Leaf)) { throw "缺少便携启动器：$portableLauncher" }
Write-Host "公网入口后端：$backend（来源：$backendSource；不会静默回退到 Edge）。"

function Test-LocalPortBusy([int]$port) {
  return $null -ne (Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1)
}

if (-not $NoStart -and -not $CheckOnly) {
  if ($publicPhoneStopEvent.WaitOne(0)) {
    try {
      Invoke-Portable @('stop')
      Write-Host '已收到本包停止请求；未建立公网 SSH 隧道。'
    } finally {
      $publicPhoneStopEvent.Dispose()
    }
    return
  }
  if ((Test-LocalPortBusy $localPort) -or (Test-LocalPortBusy $managementPort)) {
    throw "本机 phone/management 端口 $localPort/$managementPort 已被占用；未停止或接管未知进程。请在专属验收时段释放端口后重试。"
  }
  $hostArgs = @('start', '--backend', $backend, '--phone-mode', 'public-reverse', '--bind-host', '127.0.0.1', '--phone-origin', $publicOrigin, '--port', [string]$localPort)
  if (-not [string]::IsNullOrWhiteSpace($envFileValue)) { $hostArgs += @('--env-file', (ResolveProductPath $envFileValue)) }
  if ($RequireE2b) { $hostArgs += '--require-e2b' }
  Write-Host "正在通过便携启动器启动显式 public-reverse Host（backend=$backend）；用户既有后端选择不会被静默改写。"
  Invoke-Portable $hostArgs
  if ($publicPhoneStopEvent.WaitOne(0)) {
    try {
      Invoke-Portable @('stop')
      Write-Host '已收到本包停止请求；未建立公网 SSH 隧道。'
    } finally {
      $publicPhoneStopEvent.Dispose()
    }
    return
  }
}

function Test-ManagementReady {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$managementPort/api/health" -Headers @{ Origin = "http://127.0.0.1:$managementPort" } -TimeoutSec 3
    $body = $response.Content | ConvertFrom-Json
    return $body.capabilities.phonePublic -eq $true
  } catch { return $false }
}

if (-not $CheckOnly) {
  $deadline = [DateTime]::UtcNow.AddSeconds(12)
  while ([DateTime]::UtcNow -lt $deadline) {
    if ($publicPhoneStopEvent.WaitOne(0)) {
      try {
        if ($hostStartRequested) { Invoke-Portable @('stop') }
        Write-Host '已收到本包停止请求；未建立公网 SSH 隧道。'
      } finally {
        $publicPhoneStopEvent.Dispose()
      }
      return
    }
    if (Test-ManagementReady) { break }
    Start-Sleep -Milliseconds 250
  }
  if (-not (Test-ManagementReady)) { throw "Host 管理 listener 未确认 public-reverse（127.0.0.1:$managementPort）；未建立 SSH 隧道。" }
}

$forward = "127.0.0.1:$remotePort`:127.0.0.1:$localPort"
$sshTarget = "$user@$server"
$arguments = @(
  '-N', '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'PermitLocalCommand=no',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', "UserKnownHostsFile=$knownHosts",
  '-o', 'ConnectTimeout=10',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
  '-i', $identity,
  '-R', $forward,
  $sshTarget
)

if ($CheckOnly) {
  [pscustomobject]@{
    ok = $true
    server = $server
    remotePort = $remotePort
    localPort = $localPort
    managementPort = $managementPort
    backend = $backend
    backendSource = $backendSource
    requireE2b = $e2bRequired
    e2bReady = (@(Get-E2bMissing $e2bReadiness -TemplateRequired).Count -eq 0)
    e2bRuntimeComplete = $e2bReadiness.runtimeComplete
    e2bApiKeyConfigured = $e2bReadiness.apiKeyConfigured
    e2bTemplateConfigured = $e2bReadiness.templateConfigured
    publicOrigin = $origin.GetLeftPart([System.UriPartial]::Authority) + $origin.AbsolutePath.TrimEnd('/')
    identityFile = $identity
    knownHostsFile = $knownHosts
    hostStart = (-not $NoStart)
    hostStartActual = $false
    hostStartExpected = (-not $NoStart)
    tunnel = 'outbound-ssh-reverse-only'
    note = 'CheckOnly did not start Host or connect SSH.'
  } | ConvertTo-Json -Compress
  exit 0
}

try {
  if ($publicPhoneStopEvent.WaitOne(0)) {
    if ($hostStartRequested) { Invoke-Portable @('stop') }
    Write-Host '已收到本包停止请求；未建立公网 SSH 隧道。'
    return
  }

  Write-Host "Host 已确认 public-reverse；手机配对入口由电脑管理页生成：$($origin.GetLeftPart([System.UriPartial]::Authority) + $origin.AbsolutePath.TrimEnd('/'))/"
  Write-Host "正在以前台 SSH 反向隧道连接 $sshTarget。Remote 127.0.0.1:$remotePort -> Host 127.0.0.1:$localPort。"
  Write-Host '按 Ctrl+C 关闭本次公网隧道；不会强杀 Host、浏览器或修改证书。'
  $quotedArguments = ($arguments | ForEach-Object { Quote-WindowsProcessArgument ([string]$_) }) -join ' '
  $sshProcess = Start-Process -FilePath $ssh.Source -ArgumentList $quotedArguments -NoNewWindow -PassThru
  $stopRequested = $false
  $sshDeadline = [DateTime]::UtcNow.AddSeconds(12)
  while ([DateTime]::UtcNow -lt $sshDeadline -and -not $sshProcess.HasExited) {
    if ($publicPhoneStopEvent.WaitOne(250)) {
      $stopRequested = $true
      break
    }
  }
  if ($stopRequested) {
    Write-Host '已收到本包停止请求；正在关闭本脚本创建的 SSH 反向隧道。'
  } elseif ($sshProcess.HasExited) {
    throw "SSH 反向隧道在公网检查前退出（代码 $($sshProcess.ExitCode)）。"
  }

  if (-not $stopRequested) {
    $publicPath = $origin.GetLeftPart([System.UriPartial]::Authority) + $origin.AbsolutePath.TrimEnd('/') + '/'
    try {
      # Deliberately use the system certificate verifier.  No SkipCertificateCheck
      # or custom trust bypass is permitted for the one-click acceptance probe.
      $publicProbe = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri $publicPath -TimeoutSec 10
      if ($publicProbe.StatusCode -ne 200 -or $publicProbe.Content -notmatch '光语者|Lightspeaker') {
        throw "公网手机页面返回了非预期响应（HTTP $($publicProbe.StatusCode)）。"
      }
    } catch {
      throw "公网 HTTPS/TLS 或手机 listener 检查失败：$($_.Exception.Message)；未忽略证书错误。"
    }
    Write-Host "已从展机完成系统 TLS 校验并读取公网手机页面：$publicPath"
    Write-Host '这证明服务器 HTTPS→SSH→Host 手机 listener 路径已通；实体手机蜂窝/Wi-Fi 访问仍需用手机打开同一链接确认。'
    while (-not $sshProcess.HasExited) {
      if ($publicPhoneStopEvent.WaitOne(250)) {
        $stopRequested = $true
        Write-Host '已收到本包停止请求；正在关闭本脚本创建的 SSH 反向隧道。'
        break
      }
    }
    if (-not $stopRequested -and $sshProcess.ExitCode -ne 0) { throw "SSH 反向隧道已退出（代码 $($sshProcess.ExitCode)）；手机入口已断开，未自动重发任何操作。" }
  }
} finally {
  if ($sshProcess -and -not $sshProcess.HasExited) { Stop-Process -Id $sshProcess.Id -Force -ErrorAction SilentlyContinue }
  if ($publicPhoneStopEvent) { $publicPhoneStopEvent.Dispose() }
}
