[CmdletBinding()]
param(
  [ValidateSet('start', 'reset', 'restart', 'stop', 'health')]
  [string] $Command = 'start',
  [string] $HostRoot,
  [string] $LabRoot = 'E:\Lightspeaker-Acceptance-20261219\mail-lab',
  [string] $NodePath,
  [string] $JavaPath,
  [int] $HostPort = 14890,
  [int] $SmtpPort = 15125,
  [int] $ImapPort = 15143,
  [int] $HttpPort = 15180
)

# This file is intentionally ASCII-only for Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'
$scriptRoot = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$packageRoot = (Resolve-Path -LiteralPath (Join-Path $scriptRoot '..\..')).Path
if (-not $HostRoot) { $HostRoot = $packageRoot }
if (-not $PSBoundParameters.ContainsKey('LabRoot') -and $env:MAIL_LAB_ROOT) { $LabRoot = $env:MAIL_LAB_ROOT }
if (-not $PSBoundParameters.ContainsKey('HostPort') -and $env:LIGHTSPEAKER_DRILL_HOST_PORT) { $HostPort = [int]$env:LIGHTSPEAKER_DRILL_HOST_PORT }
if (-not $PSBoundParameters.ContainsKey('SmtpPort') -and $env:MAIL_LAB_SMTP_PORT) { $SmtpPort = [int]$env:MAIL_LAB_SMTP_PORT }
if (-not $PSBoundParameters.ContainsKey('ImapPort') -and $env:MAIL_LAB_IMAP_PORT) { $ImapPort = [int]$env:MAIL_LAB_IMAP_PORT }
if (-not $PSBoundParameters.ContainsKey('HttpPort') -and $env:MAIL_LAB_HTTP_PORT) { $HttpPort = [int]$env:MAIL_LAB_HTTP_PORT }

function Resolve-Executable([string] $Requested, [string] $EnvironmentName, [string[]] $Candidates, [string] $CommandName) {
  $choices = New-Object System.Collections.Generic.List[string]
  if ($Requested) { [void]$choices.Add($Requested) }
  $configured = [Environment]::GetEnvironmentVariable($EnvironmentName)
  if ($configured) { [void]$choices.Add($configured) }
  foreach ($candidate in $Candidates) { if ($candidate) { [void]$choices.Add($candidate) } }
  foreach ($choice in $choices) { if (Test-Path -LiteralPath $choice -PathType Leaf) { return (Resolve-Path -LiteralPath $choice).Path } }
  $command = Get-Command $CommandName -ErrorAction SilentlyContinue
  if ($command -and (Test-Path -LiteralPath $command.Source -PathType Leaf)) { return $command.Source }
  throw "$CommandName was not found; install it or set $EnvironmentName in this process."
}

function Resolve-Node {
  $node = Resolve-Executable $NodePath 'LIGHTSPEAKER_NODE' @((Join-Path $packageRoot 'runtime\node\node.exe'), 'E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe') 'node.exe'
  $version = (& $node --version).Trim()
  if ($version -notmatch '^v24\.') { throw "Node 24 is required; found $version" }
  return $node
}

function Resolve-Java {
  $javaHome = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin\java.exe' } else { $null }
  $jdks = @()
  if ($env:USERPROFILE -and (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.jdks'))) {
    $jdks = Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.jdks') -Filter 'java.exe' -File -Recurse -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -ExpandProperty FullName
  }
  $java = Resolve-Executable $JavaPath 'MAIL_LAB_JAVA' @($javaHome, $jdks, 'C:\Program Files\Java\jdk-23\bin\java.exe') 'java.exe'
  $probe = New-Object System.Diagnostics.ProcessStartInfo
  $probe.FileName = $java
  $probe.Arguments = '-version'
  $probe.UseShellExecute = $false
  $probe.CreateNoWindow = $true
  $probe.RedirectStandardOutput = $true
  $probe.RedirectStandardError = $true
  $process = [Diagnostics.Process]::Start($probe)
  $versionText = $process.StandardError.ReadToEnd() + $process.StandardOutput.ReadToEnd()
  $process.WaitForExit()
  if ($versionText -notmatch 'version "23(?:\.|"|\+)') { throw "JDK 23 is required for the GreenMail source launcher" }
  return $java
}

function Ensure-Password {
  if ($env:MAIL_LAB_PASSWORD -and $env:MAIL_LAB_PASSWORD.Length -ge 12) { return }
  if (-not [Environment]::UserInteractive) { throw 'MAIL_LAB_PASSWORD is required for start/reset in a non-interactive process.' }
  $secure = Read-Host 'Enter one temporary synthetic mailbox password (hidden; never use a real password)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if ([string]::IsNullOrWhiteSpace($plain) -or $plain.Length -lt 12) { throw 'The temporary password must have at least 12 characters.' }
  $env:MAIL_LAB_PASSWORD = $plain
}

$node = Resolve-Node
$orchestrator = Join-Path $packageRoot 'e2e\mail-lab\portable-drill.mjs'
if (-not (Test-Path -LiteralPath $orchestrator -PathType Leaf)) { throw "Missing portable drill entry: $orchestrator" }
if ($Command -in @('start', 'reset', 'restart')) {
  Ensure-Password
  $java = Resolve-Java
  $env:MAIL_LAB_JAVA = $java
}
$env:MAIL_LAB_ROOT = (Resolve-Path -LiteralPath $LabRoot).Path
$env:LIGHTSPEAKER_PORTABLE_ROOT = (Resolve-Path -LiteralPath $HostRoot).Path
$env:MAIL_LAB_NODE = $node
$env:LIGHTSPEAKER_DRILL_HOST_PORT = [string]$HostPort
$env:MAIL_LAB_SMTP_PORT = [string]$SmtpPort
$env:MAIL_LAB_IMAP_PORT = [string]$ImapPort
$env:MAIL_LAB_HTTP_PORT = [string]$HttpPort
$arguments = @($orchestrator, $Command, '--host-root', $HostRoot, '--lab-root', $LabRoot, '--node', $node, '--host-port', $HostPort, '--smtp-port', $SmtpPort, '--imap-port', $ImapPort, '--http-port', $HttpPort)
if ($env:MAIL_LAB_JAVA) { $arguments += @('--java', $env:MAIL_LAB_JAVA) }
& $node @arguments
exit $LASTEXITCODE
