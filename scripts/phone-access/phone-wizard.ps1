$ErrorActionPreference = 'Stop'

$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$productDirectory = [IO.Path]::GetFullPath((Join-Path $scriptDirectory '..\..'))
$startScript = Join-Path $productDirectory 'scripts\start.ps1'
$portableRunHost = Join-Path $productDirectory 'scripts\run-host.cjs'
$portableEntry = @(
  (Join-Path $productDirectory 'dist\src\host\cli.js'),
  (Join-Path $productDirectory 'dist\src\host\main.js')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
$checkScript = Join-Path $scriptDirectory 'check.mjs'
$userDirectory = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)

function Write-Guide([string] $Message) {
  Write-Host "`n$Message" -ForegroundColor Yellow
}

function Get-PrivateIpv4Options {
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $options = [Collections.Generic.List[object]]::new()
  foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($adapter.OperationalStatus -ne [Net.NetworkInformation.OperationalStatus]::Up) { continue }
    if ($adapter.NetworkInterfaceType -eq [Net.NetworkInformation.NetworkInterfaceType]::Loopback) { continue }
    foreach ($address in $adapter.GetIPProperties().UnicastAddresses) {
      $text = $address.Address.ToString()
      if ($address.Address.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { continue }
      if (-not (Test-PrivateIpv4 $text)) { continue }
      if ($seen.Add($text)) {
        $adapterType = ([Net.NetworkInformation.NetworkInterfaceType]$adapter.NetworkInterfaceType).ToString()
        $options.Add([PSCustomObject]@{ Address = $text; Adapter = "$($adapter.Name) [$adapterType]" })
      }
    }
  }
  return $options.ToArray()
}

function Test-PrivateIpv4([string] $Address) {
  $parts = $Address.Split('.') | ForEach-Object { [int]$_ }
  if ($parts.Count -ne 4) { return $false }
  $first = $parts[0]; $second = $parts[1]
  return ($first -eq 10) -or
    ($first -eq 172 -and $second -ge 16 -and $second -le 31) -or
    ($first -eq 192 -and $second -eq 168) -or
    ($first -eq 169 -and $second -eq 254)
}

function Select-File([string] $Title, [string] $Filter, [string] $InitialDirectory) {
  Add-Type -AssemblyName System.Windows.Forms
  $dialog = [System.Windows.Forms.OpenFileDialog]::new()
  $dialog.Title = $Title
  $dialog.Filter = $Filter
  $dialog.InitialDirectory = $InitialDirectory
  $dialog.CheckFileExists = $true
  $dialog.Multiselect = $false
  if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { return $null }
  return $dialog.FileName
}

function Test-UserPrivateKey([string] $Path) {
  try {
    $full = [IO.Path]::GetFullPath($Path)
    $item = Get-Item -LiteralPath $full -Force
    if ($item.PSIsContainer -or (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { return $false }
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $adminSid = (New-Object Security.Principal.NTAccount('BUILTIN', 'Administrators')).Translate([Security.Principal.SecurityIdentifier]).Value
    $trustedSids = @($currentSid, 'S-1-5-18', $adminSid)
    foreach ($candidate in @($full, (Split-Path -Parent $full))) {
      $candidateItem = Get-Item -LiteralPath $candidate -Force
      if (($candidateItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
      $acl = Get-Acl -LiteralPath $candidate
      $ownerSid = (New-Object Security.Principal.NTAccount($acl.Owner)).Translate([Security.Principal.SecurityIdentifier]).Value
      if ($ownerSid -ne $currentSid) { return $false }
      foreach ($rule in $acl.Access) {
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        try { $ruleSid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $false }
        if ($trustedSids -notcontains $ruleSid) { return $false }
      }
    }
    return $true
  } catch { }
  return $false
}

function Find-Node {
  $candidate = Join-Path $productDirectory 'runtime\node\node.exe'
  if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  return $null
}

function Restore-ProcessEnvironment([hashtable] $Saved, [string] $SavedPath) {
  foreach ($name in $Saved.Keys) {
    [Environment]::SetEnvironmentVariable($name, $Saved[$name], 'Process')
  }
  [Environment]::SetEnvironmentVariable('Path', $SavedPath, 'Process')
}

function Quote-ProcessArgument([string] $Value) {
  if ($Value -notmatch '[\s"]') { return $Value }
  return '"' + $Value.Replace('"', '\"') + '"'
}

function Start-LanHostAndOpenManagement([string] $StartScriptPath, [string] $PortableRunHost, [string] $PortableEntry, [string] $NodePath, [string] $ProductRoot, [string] $HostAddress, [int] $HostPort, [string] $ManagementUrl) {
  $powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (Test-Path -LiteralPath $StartScriptPath -PathType Leaf) {
    if (-not (Test-Path -LiteralPath $powershell)) { $powershell = 'powershell.exe' }
    $fileArguments = @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Quote-ProcessArgument $StartScriptPath), '--host', $HostAddress, '--port', ([string]$HostPort))
    $hostProcess = Start-Process -FilePath $powershell -ArgumentList $fileArguments -WorkingDirectory $ProductRoot -PassThru
  } elseif ((Test-Path -LiteralPath $PortableRunHost -PathType Leaf) -and -not [String]::IsNullOrWhiteSpace($PortableEntry) -and (Test-Path -LiteralPath $PortableEntry -PathType Leaf) -and (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
    $dataDirectory = Join-Path $ProductRoot 'data'
    $portableArguments = @((Quote-ProcessArgument $PortableRunHost), (Quote-ProcessArgument $PortableEntry), '--host', $HostAddress, '--port', ([string]$HostPort), '--data-dir', (Quote-ProcessArgument $dataDirectory))
    $hostProcess = Start-Process -FilePath $NodePath -ArgumentList $portableArguments -WorkingDirectory $ProductRoot -PassThru
  } else {
    throw '找不到可用的 Host 启动入口：需要 scripts/start.ps1，或便携包内的 runtime/node、scripts/run-host.cjs 和 dist/src/host/main.js。'
  }
  $opened = $false
  for ($attempt = 0; $attempt -lt 120; $attempt++) {
    if ($hostProcess.HasExited) { break }
    try {
      $probe = Invoke-WebRequest -UseBasicParsing -Uri "$ManagementUrl/manage" -TimeoutSec 1
      if ($probe.StatusCode -ge 200 -and $probe.StatusCode -lt 400) {
        Start-Process $ManagementUrl | Out-Null
        $opened = $true
        break
      }
    } catch { }
    Start-Sleep -Milliseconds 250
  }
  if (-not $opened) { Write-Guide "Host 尚未打开管理页；请手动打开 $ManagementUrl/manage。" }
  $hostProcess.WaitForExit()
  return $hostProcess.ExitCode
}

Write-Host 'Lightspeaker 手机局域网连接向导' -ForegroundColor Cyan
Write-Host '不会安装证书、复制私钥、修改 .env、防火墙或路由器。取消即可保留本机模式。'
Write-Host ''
Write-Host '[1] 配置手机局域网 HTTPS'
Write-Host '[2] 回到本机 loopback 页面'
Write-Host '[0] 退出'
$mode = Read-Host '请选择'
if ($mode -eq '2') {
  & (Join-Path $scriptDirectory 'open-loopback.cmd')
  exit $LASTEXITCODE
}
if ($mode -ne '1') { exit 0 }

$ipOptions = Get-PrivateIpv4Options
if ($ipOptions.Count -eq 0) {
  Write-Guide '没有检测到可用的私有 IPv4 网卡。未启动 LAN 模式；请双击 open-loopback.cmd 使用同机入口。'
  Read-Host '按 Enter 关闭'
  exit 1
}
Write-Host "`n检测到的私有 IPv4（必须显式选择，向导不会自动绑定）：" -ForegroundColor Green
for ($index = 0; $index -lt $ipOptions.Count; $index++) {
  Write-Host "[$($index + 1)] $($ipOptions[$index].Address)  [$($ipOptions[$index].Adapter)]"
}
$choiceText = Read-Host '输入编号'
[int]$choice = 0
if (-not [int]::TryParse($choiceText, [ref]$choice) -or $choice -lt 1 -or $choice -gt $ipOptions.Count) {
  Write-Guide '没有选择有效的私有地址。未启动 LAN 模式。'
  Read-Host '按 Enter 关闭'
  exit 1
}
$selectedAddress = $ipOptions[$choice - 1].Address

$portText = Read-Host '手机 HTTPS 端口（直接按 Enter 使用 4780）'
if ([String]::IsNullOrWhiteSpace($portText)) { $portText = '4780' }
[int]$port = 0
if (-not [int]::TryParse($portText, [ref]$port) -or $port -lt 1024 -or $port -gt 65534) {
  Write-Guide '端口必须是 1024 到 65534；未启动 LAN 模式。'
  Read-Host '按 Enter 关闭'
  exit 1
}

$certificatePath = Select-File '选择由你持有的服务器证书（只读检查，不会复制）' '证书 (*.pem;*.crt;*.cer)|*.pem;*.crt;*.cer|所有文件 (*.*)|*.*' $userDirectory
if ([String]::IsNullOrWhiteSpace($certificatePath)) {
  Write-Guide '没有选择证书。未启动 LAN 模式；请准备包含所选 IP SAN 的自有证书，或使用 loopback。'
  Read-Host '按 Enter 关闭'
  exit 1
}
$keyPath = Select-File '选择当前用户私有目录中的私钥（不会显示、复制或打包）' '私钥 (*.key;*.pem;*.p8)|*.key;*.pem;*.p8|所有文件 (*.*)|*.*' $userDirectory
if ([String]::IsNullOrWhiteSpace($keyPath) -or -not (Test-UserPrivateKey $keyPath)) {
  Write-Guide '私钥必须位于当前用户拥有、ACL 未向其他主体开放且没有重解析点的目录中；向导不会自动修改权限。没有启动任何网络入口。'
  Read-Host '按 Enter 关闭'
  exit 1
}

$node = Find-Node
if ($null -eq $node) {
  Write-Guide '找不到 Node 24；没有启动任何网络入口。'
  Read-Host '按 Enter 关闭'
  exit 1
}
$phoneOrigin = "https://$selectedAddress`:$port"
$managementOrigin = "http://127.0.0.1:$($port + 1)"
$envNames = @('LIGHTSPEAKER_PHONE_MODE', 'LIGHTSPEAKER_BIND_HOST', 'LIGHTSPEAKER_PHONE_ORIGIN', 'LIGHTSPEAKER_PHONE_ALLOWED_ORIGINS', 'LIGHTSPEAKER_TLS_CERT', 'LIGHTSPEAKER_TLS_KEY', 'LIGHTSPEAKER_TLS_CA')
$saved = @{}
foreach ($name in $envNames) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
$savedPath = [Environment]::GetEnvironmentVariable('Path', 'Process')
try {
  [Environment]::SetEnvironmentVariable('LIGHTSPEAKER_PHONE_MODE', 'lan-https', 'Process')
  [Environment]::SetEnvironmentVariable('LIGHTSPEAKER_BIND_HOST', $selectedAddress, 'Process')
  [Environment]::SetEnvironmentVariable('LIGHTSPEAKER_PHONE_ORIGIN', $phoneOrigin, 'Process')
  [Environment]::SetEnvironmentVariable('LIGHTSPEAKER_PHONE_ALLOWED_ORIGINS', $phoneOrigin, 'Process')
  [Environment]::SetEnvironmentVariable('LIGHTSPEAKER_TLS_CERT', $certificatePath, 'Process')
  [Environment]::SetEnvironmentVariable('LIGHTSPEAKER_TLS_KEY', $keyPath, 'Process')
  [Environment]::SetEnvironmentVariable('LIGHTSPEAKER_TLS_CA', $null, 'Process')
  [Environment]::SetEnvironmentVariable('Path', "$(Split-Path -Parent $node);$savedPath", 'Process')

  $checkOutput = (& $node $checkScript '--from-env' '--host' $selectedAddress 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    Write-Guide "证书检查未通过：$checkOutput`n未启动任何网络入口。"
    Read-Host '按 Enter 关闭'
    exit 1
  }
  $certificateInfo = $checkOutput | ConvertFrom-Json
  Write-Host "`n证书检查通过：SAN 覆盖 $selectedAddress，有效期至 $($certificateInfo.validTo)。" -ForegroundColor Green
  Write-Host "公开 SHA-256 指纹：$($certificateInfo.fingerprint256)"
  if ($certificateInfo.selfSigned) {
    Write-Host '这是自签证书；手机必须由用户手动信任这张公开证书。' -ForegroundColor Yellow
  } else {
    Write-Host '手机必须信任该证书的签发 CA；只传公开 CA 证书，不传私钥。' -ForegroundColor Yellow
  }
  Write-Host "手机入口：$phoneOrigin/phone" -ForegroundColor Cyan
  Write-Host "电脑管理页：$managementOrigin/manage" -ForegroundColor Cyan
  Write-Host '浏览器出现证书警告时停止，不要忽略警告；按 Ctrl+C 可关闭 Host。'
  Write-Host 'Host 退出后，双击 open-loopback.cmd 可回到本机页面。'
  Write-Host ''
  $exitCode = Start-LanHostAndOpenManagement $startScript $portableRunHost $portableEntry $node $productDirectory $selectedAddress $port $managementOrigin
} catch {
  Write-Guide "向导未启动 Host：$($_.Exception.Message)"
  $exitCode = 1
} finally {
  Restore-ProcessEnvironment $saved $savedPath
}
Write-Host "`nLAN Host 已退出。需要同机使用时，双击 open-loopback.cmd。"
Read-Host '按 Enter 关闭'
if ($null -eq $exitCode) { $exitCode = 0 }
exit $exitCode
