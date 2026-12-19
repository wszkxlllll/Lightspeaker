[CmdletBinding()]
param(
  [string]$ConfigFile,
  [switch]$CheckOnly,
  [switch]$NoStart,
  [switch]$Stop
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

# Stopping the package is a local ownership operation.  It must remain
# available even when the public SSH identity has expired or the server-side
# public-phone.json has not been mounted on this machine.
if ($Stop) {
  if (-not (Test-Path -LiteralPath $portableNode -PathType Leaf)) { throw "缺少便携 Node24：$portableNode" }
  if (-not (Test-Path -LiteralPath $portableLauncher -PathType Leaf)) { throw "缺少便携启动器：$portableLauncher" }
  Invoke-Portable @('stop')
  Write-Host '已请求本包 Host 优雅停止；未强杀未知进程。'
  exit 0
}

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

function ResolveProductPath([string]$value) {
  if ([System.IO.Path]::IsPathRooted($value)) { return [System.IO.Path]::GetFullPath($value) }
  return [System.IO.Path]::GetFullPath((Join-Path $productDirectory $value))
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
  if ((Test-LocalPortBusy $localPort) -or (Test-LocalPortBusy $managementPort)) {
    throw "本机 phone/management 端口 $localPort/$managementPort 已被占用；未停止或接管未知进程。请在专属验收时段释放端口后重试。"
  }
  $hostArgs = @('start', '--backend', $backend, '--phone-mode', 'public-reverse', '--bind-host', '127.0.0.1', '--phone-origin', $publicOrigin, '--port', [string]$localPort)
  if (-not [string]::IsNullOrWhiteSpace($envFileValue)) { $hostArgs += @('--env-file', (ResolveProductPath $envFileValue)) }
  Write-Host "正在通过便携启动器启动显式 public-reverse Host（backend=$backend）；用户既有后端选择不会被静默改写。"
  Invoke-Portable $hostArgs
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
  while ([DateTime]::UtcNow -lt $deadline -and -not (Test-ManagementReady)) { Start-Sleep -Milliseconds 250 }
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
    publicOrigin = $origin.GetLeftPart([System.UriPartial]::Authority) + $origin.AbsolutePath.TrimEnd('/')
    identityFile = $identity
    knownHostsFile = $knownHosts
    hostStart = (-not $NoStart)
    tunnel = 'outbound-ssh-reverse-only'
    note = 'CheckOnly did not start Host or connect SSH.'
  } | ConvertTo-Json -Compress
  exit 0
}

Write-Host "Host 已确认 public-reverse；手机配对入口由电脑管理页生成：$($origin.GetLeftPart([System.UriPartial]::Authority) + $origin.AbsolutePath.TrimEnd('/'))/"
Write-Host "正在以前台 SSH 反向隧道连接 $sshTarget。Remote 127.0.0.1:$remotePort -> Host 127.0.0.1:$localPort。"
Write-Host '按 Ctrl+C 关闭本次公网隧道；不会强杀 Host、浏览器或修改证书。'
$sshProcess = Start-Process -FilePath $ssh.Source -ArgumentList $arguments -NoNewWindow -PassThru
try {
  $sshDeadline = [DateTime]::UtcNow.AddSeconds(12)
  while ([DateTime]::UtcNow -lt $sshDeadline -and -not $sshProcess.HasExited) {
    Start-Sleep -Milliseconds 250
  }
  if ($sshProcess.HasExited) { throw "SSH 反向隧道在公网检查前退出（代码 $($sshProcess.ExitCode)）。" }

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
  Wait-Process -Id $sshProcess.Id
  if ($sshProcess.ExitCode -ne 0) { throw "SSH 反向隧道已退出（代码 $($sshProcess.ExitCode)）；手机入口已断开，未自动重发任何操作。" }
} finally {
  if ($sshProcess -and -not $sshProcess.HasExited) { Stop-Process -Id $sshProcess.Id -Force -ErrorAction SilentlyContinue }
}
