[CmdletBinding()]
param(
  [ValidateSet('start', 'reset', 'stop', 'health', 'smoke', 'prepare')]
  [string] $Command = 'start',
  [string] $LabRoot = 'E:\Lightspeaker-Acceptance-20261219\mail-lab',
  [string] $NodePath,
  [string] $JavaPath,
  [string] $SourceRoot,
  [int] $SmtpPort = 15225,
  [int] $ImapPort = 15143,
  [int] $HttpPort = 15180,
  [switch] $Detached
)

$ErrorActionPreference = 'Stop'
if (-not $PSBoundParameters.ContainsKey('LabRoot') -and $env:MAIL_LAB_ROOT) { $LabRoot = $env:MAIL_LAB_ROOT }
if (-not $PSBoundParameters.ContainsKey('SourceRoot') -and $env:MAIL_LAB_SOURCE_ROOT) { $SourceRoot = $env:MAIL_LAB_SOURCE_ROOT }
if (-not $PSBoundParameters.ContainsKey('SmtpPort') -and $env:MAIL_LAB_SMTP_PORT) { $SmtpPort = [int]$env:MAIL_LAB_SMTP_PORT }
if (-not $PSBoundParameters.ContainsKey('ImapPort') -and $env:MAIL_LAB_IMAP_PORT) { $ImapPort = [int]$env:MAIL_LAB_IMAP_PORT }
if (-not $PSBoundParameters.ContainsKey('HttpPort') -and $env:MAIL_LAB_HTTP_PORT) { $HttpPort = [int]$env:MAIL_LAB_HTTP_PORT }
$scriptRoot = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $scriptRoot '..\..')).Path
$mailScript = Join-Path $repoRoot 'e2e\mail-lab\mail-lab.mjs'

function Resolve-Executable([string] $Requested, [string] $EnvironmentName, [string[]] $Candidates, [string] $CommandName) {
  $choices = New-Object System.Collections.Generic.List[string]
  if ($Requested) { [void]$choices.Add($Requested) }
  $configured = [Environment]::GetEnvironmentVariable($EnvironmentName)
  if ($configured) { [void]$choices.Add($configured) }
  foreach ($candidate in $Candidates) { if ($candidate) { [void]$choices.Add($candidate) } }
  foreach ($choice in $choices) {
    if (Test-Path -LiteralPath $choice -PathType Leaf) { return (Resolve-Path -LiteralPath $choice).Path }
  }
  $command = Get-Command $CommandName -ErrorAction SilentlyContinue
  if ($command -and (Test-Path -LiteralPath $command.Source -PathType Leaf)) { return $command.Source }
  throw "$CommandName was not found. Install it or set $EnvironmentName in this PowerShell process; this wrapper does not read legacy repository configuration."
}

function Resolve-Node {
  $candidates = @(
    (Join-Path $repoRoot 'runtime\node\node.exe'),
    'E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe'
  )
  $node = Resolve-Executable $NodePath 'LIGHTSPEAKER_NODE' $candidates 'node.exe'
  $version = (& $node --version).Trim()
  if ($version -notmatch '^v24\.') { throw "Node 24 is required; found $version ($node)" }
  return $node
}

function Resolve-Java {
  $javaHomeCandidate = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin\java.exe' } else { $null }
  $userJdks = @()
  if ($env:USERPROFILE -and (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.jdks'))) {
    $userJdks = Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.jdks') -Filter 'java.exe' -File -Recurse -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -ExpandProperty FullName
  }
  $adoptium = @()
  if (Test-Path -LiteralPath 'C:\Program Files\Eclipse Adoptium') {
    $adoptium = Get-ChildItem -LiteralPath 'C:\Program Files\Eclipse Adoptium' -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^jdk-23' } |
      ForEach-Object { Join-Path $_.FullName 'bin\java.exe' }
  }
  $candidates = @($javaHomeCandidate, $userJdks, 'C:\Program Files\Java\jdk-23\bin\java.exe', $adoptium)
  $java = Resolve-Executable $JavaPath 'MAIL_LAB_JAVA' $candidates 'java.exe'
  $versionProbe = New-Object System.Diagnostics.ProcessStartInfo
  $versionProbe.FileName = $java
  $versionProbe.Arguments = '-version'
  $versionProbe.UseShellExecute = $false
  $versionProbe.CreateNoWindow = $true
  $versionProbe.RedirectStandardOutput = $true
  $versionProbe.RedirectStandardError = $true
  $versionProcess = [Diagnostics.Process]::Start($versionProbe)
  $versionText = $versionProcess.StandardError.ReadToEnd() + $versionProcess.StandardOutput.ReadToEnd()
  $versionProcess.WaitForExit()
  if ($versionText -notmatch 'version "23(?:\.|"|\+)') { throw "JDK 23 is required for Java source-file mode; the selected Java is not compatible: $java" }
  return $java
}

function Require-File([string] $Path, [string] $Description) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Missing ${Description}: $Path" }
}

function Ensure-MailLabAssets([string] $Action, [string] $Node, [string] $Java) {
  Require-File $mailScript 'mail-lab entry point'
  $roundcube = Join-Path $LabRoot 'runtime\assets\roundcubemail-1.7.7\public_html\index.php'
  $php = Join-Path $LabRoot 'runtime\assets\php\php.exe'
  $greenmail = Join-Path $LabRoot 'runtime\assets\greenmail-standalone-2.1.18.jar'
  $prepared = (Test-Path -LiteralPath $roundcube -PathType Leaf) -and (Test-Path -LiteralPath $php -PathType Leaf) -and (Test-Path -LiteralPath $greenmail -PathType Leaf)
  if ($prepared) { return }
  if (-not $SourceRoot) {
    throw "Isolated mail-lab assets are not prepared. The user package does not include third-party bulk; point -LabRoot at an independently prepared E: asset directory. Only a developer should use -SourceRoot for a read-only preparation."
  }
  $prepareArgs = @($mailScript, 'prepare', '--lab-root', $LabRoot, '--source-root', $SourceRoot, '--java', $Java, '--smtp-port', $SmtpPort, '--imap-port', $ImapPort, '--http-port', $HttpPort)
  & $Node @prepareArgs
  if ($LASTEXITCODE -ne 0) { throw 'mail-lab asset preparation failed' }
}

function Ensure-Password {
  if ($env:MAIL_LAB_PASSWORD -and $env:MAIL_LAB_PASSWORD.Length -ge 12) { return }
  if (-not [Environment]::UserInteractive) { throw 'MAIL_LAB_PASSWORD is not set; non-interactive startup will not generate an invisible login password.' }
  $secure = Read-Host 'Enter a temporary synthetic mailbox password (hidden; never use a real account password)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
  if ([string]::IsNullOrWhiteSpace($plain) -or $plain.Length -lt 12) { throw 'The synthetic mailbox password must have at least 12 characters.' }
  $env:MAIL_LAB_PASSWORD = $plain
}

function Quote-ProcessArgument([string] $Value) {
  if ($Value -notmatch '[\s"]') { return $Value }
  return '"' + ($Value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

function Start-DetachedMailLab([string[]] $Arguments, [string] $Node) {
  $logDirectory = Join-Path $LabRoot 'state\logs'
  New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
  $stdoutPath = Join-Path $logDirectory 'supervisor.stdout.log'
  $stderrPath = Join-Path $logDirectory 'supervisor.stderr.log'
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $Node
  $info.Arguments = (($Arguments | ForEach-Object { Quote-ProcessArgument ([string]$_) }) -join ' ')
  $info.WorkingDirectory = $repoRoot
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  foreach ($entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) {
    $info.EnvironmentVariables[[string]$entry.Key] = [string]$entry.Value
  }
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $info
  if (-not $process.Start()) { throw 'Could not start the isolated mail-lab supervisor process.' }
  Register-ObjectEvent -InputObject $process -EventName OutputDataReceived -Action {
    if ($EventArgs.Data) { Add-Content -LiteralPath $using:stdoutPath -Value $EventArgs.Data -Encoding UTF8 }
  } | Out-Null
  Register-ObjectEvent -InputObject $process -EventName ErrorDataReceived -Action {
    if ($EventArgs.Data) { Add-Content -LiteralPath $using:stderrPath -Value $EventArgs.Data -Encoding UTF8 }
  } | Out-Null
  $process.BeginOutputReadLine()
  $process.BeginErrorReadLine()
  return $process
}

function Wait-MailLabHealth([string] $Node) {
  $healthArgs = @($mailScript, 'health', '--lab-root', $LabRoot, '--smtp-port', $SmtpPort, '--imap-port', $ImapPort, '--http-port', $HttpPort)
  $deadline = (Get-Date).AddSeconds(35)
  while ((Get-Date) -lt $deadline) {
    $raw = (& $Node @healthArgs 2>$null | Out-String).Trim()
    try {
      $health = $raw | ConvertFrom-Json
      if ($health.ok -eq $true) {
        Write-Output ($health | ConvertTo-Json -Depth 5)
        return
      }
    } catch {}
    Start-Sleep -Milliseconds 250
  }
  throw 'The mail-lab supervisor did not pass health checks within 35 seconds. Inspect isolated state\logs; do not restart or stop another service.'
}

if (-not (Test-Path -LiteralPath $LabRoot)) { New-Item -ItemType Directory -Force -Path $LabRoot | Out-Null }
$LabRoot = (Resolve-Path -LiteralPath $LabRoot).Path
$node = Resolve-Node
$java = $null
if ($Command -in @('start', 'reset', 'smoke', 'prepare')) {
  $java = Resolve-Java
  Ensure-MailLabAssets $Command $node $java
}
if ($Command -in @('start', 'reset')) { Ensure-Password }

# These values are intentionally process-local. The product's Host config reads
# the same names when it is launched from this PowerShell process; no password
# or reader credential is written to a file or placed on a command line.
$env:MAIL_LAB_ROOT = $LabRoot
$env:MAIL_LAB_SMTP_PORT = [string]$SmtpPort
$env:MAIL_LAB_IMAP_PORT = [string]$ImapPort
$env:MAIL_LAB_HTTP_PORT = [string]$HttpPort
$env:MAIL_LAB_JAVA = if ($java) { $java } else { $env:MAIL_LAB_JAVA }
$env:LIGHTSPEAKER_MAIL_IMAP_HOST = '127.0.0.1'
$env:LIGHTSPEAKER_MAIL_IMAP_PORT = [string]$ImapPort
if ($env:MAIL_LAB_PASSWORD) { $env:LIGHTSPEAKER_MAIL_PASSWORD = $env:MAIL_LAB_PASSWORD }

$arguments = @($mailScript, $Command, '--lab-root', $LabRoot, '--smtp-port', $SmtpPort, '--imap-port', $ImapPort, '--http-port', $HttpPort)
if ($java) { $arguments += @('--java', $java) }
if ($SourceRoot) { $arguments += @('--source-root', $SourceRoot) }
if ($Detached -and $Command -in @('start', 'reset')) {
  $child = Start-DetachedMailLab $arguments $node
  try {
    Wait-MailLabHealth $node
    Write-Output "mail-lab started in an isolated process (PID $($child.Id)). Roundcube: http://127.0.0.1:$HttpPort/"
  } catch {
    if (-not $child.HasExited) { $child.Kill() }
    throw
  } finally {
    $child.Dispose()
  }
  exit 0
}
& $node @arguments
exit $LASTEXITCODE
