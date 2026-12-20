[CmdletBinding()]
param(
  [ValidateSet('start', 'smart-start', 'stop', 'health')]
  [string] $MailCommand = 'health',
  [string] $LabRoot,
  [string] $EnvFile,
  [string] $HostRoot,
  [int] $HostPort = 0,
  [int] $SmtpPort = 0,
  [int] $ImapPort = 0,
  [int] $HttpPort = 0,
  [switch] $NoOpen,
  [switch] $RequireVoice
)

# Keep this wrapper ASCII-only for Windows PowerShell 5.1. The package guide is
# UTF-8 Chinese; this boundary only validates paths and delegates to drill.ps1.
$ErrorActionPreference = 'Stop'
$scriptRoot = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$packageRoot = (Resolve-Path -LiteralPath (Join-Path $scriptRoot '..\..')).Path
$drill = Join-Path $scriptRoot 'drill.ps1'
$defaultLabRoot = 'E:\Lightspeaker-Portable-MailLab'
$acceptanceRoot = [IO.Path]::GetFullPath('E:\Lightspeaker-Acceptance-20261219')
$metadataPath = Join-Path $packageRoot 'run\mail-drill\round.json'

function FullPath([string] $Value) {
  return [IO.Path]::GetFullPath($Value)
}

function IsSameOrChild([string] $Path, [string] $Parent) {
  $normalizedPath = (FullPath $Path).TrimEnd('\')
  $normalizedParent = (FullPath $Parent).TrimEnd('\')
  return [StringComparer]::OrdinalIgnoreCase.Equals($normalizedPath, $normalizedParent) -or
    $normalizedPath.StartsWith($normalizedParent + '\', [StringComparison]::OrdinalIgnoreCase)
}

function ReadMetadata {
  if (-not (Test-Path -LiteralPath $metadataPath -PathType Leaf)) { return $null }
  try { return (Get-Content -LiteralPath $metadataPath -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

function SelectLabRoot {
  if (-not $LabRoot) {
    $metadata = ReadMetadata
    if ($metadata -and $MailCommand -in @('stop', 'health') -and $metadata.labRoot) {
      $LabRoot = [string]$metadata.labRoot
    } else {
      $answer = Read-Host "Independent mail-lab directory (default $defaultLabRoot; never use the active acceptance directory)"
      $LabRoot = if ([string]::IsNullOrWhiteSpace($answer)) { $defaultLabRoot } else { $answer.Trim() }
    }
  }
  $LabRoot = FullPath $LabRoot
  if (IsSameOrChild $LabRoot $acceptanceRoot) {
    throw 'Refusing the active acceptance directory. Choose a separate E: mail-lab directory.'
  }
  if (IsSameOrChild $LabRoot $packageRoot) {
    throw 'Refusing a mail-lab directory inside the product package. Keep runtime state outside the package.'
  }
  return $LabRoot
}

function SelectHostRoot {
  if (-not $HostRoot) {
    $metadata = ReadMetadata
    if ($metadata -and $MailCommand -in @('stop', 'health') -and $metadata.hostRoot) { $HostRoot = [string]$metadata.hostRoot }
    else { $HostRoot = $packageRoot }
  }
  $HostRoot = FullPath $HostRoot
  foreach ($relative in @('scripts\run-host.cjs', 'dist\src\host\main.js', 'e2e\mail-lab\portable-drill.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $HostRoot $relative) -PathType Leaf)) {
      throw "Portable Host package is incomplete: $relative"
    }
  }
  return $HostRoot
}

function SelectPort([string] $Label, [int] $Value, [int] $Default) {
  if ($Value -gt 0) { return $Value }
  $answer = Read-Host "$Label port (default $Default; must be free and distinct)"
  if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
  $parsed = 0
  if (-not [int]::TryParse($answer.Trim(), [ref]$parsed)) { throw "$Label port must be an integer" }
  return $parsed
}

function AssertPorts([int] $HostValue, [int] $SmtpValue, [int] $ImapValue, [int] $HttpValue) {
  $values = @($HostValue, $SmtpValue, $ImapValue, $HttpValue)
  if ($values | Where-Object { $_ -lt 1024 -or $_ -gt 65535 }) { throw 'Mail-lab ports must be between 1024 and 65535.' }
  if (@($values | Select-Object -Unique).Count -ne $values.Count) { throw 'Host and mail ports must be distinct.' }
  $acceptancePorts = @(14890, 15125, 15143, 15180, 15225)
  if ($values | Where-Object { $acceptancePorts -contains $_ }) {
    throw 'The selected port overlaps the active acceptance defaults. Choose a separate port group.'
  }
}

function AssertPreparedLab {
  if (-not (Test-Path -LiteralPath $LabRoot -PathType Container)) {
    throw "Independent LabRoot does not exist: $LabRoot. Prepare a separate runtime/assets directory first; the package never copies acceptance state or credentials."
  }
  if ($MailCommand -notin @('start', 'smart-start')) { return }
  $required = @(
    'runtime\assets\roundcubemail-1.7.7\public_html\index.php',
    'runtime\assets\php\php.exe',
    'runtime\assets\greenmail-standalone-2.1.18.jar'
  )
  foreach ($relative in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $LabRoot $relative) -PathType Leaf)) {
      throw "Independent LabRoot is not prepared: $relative is missing. Copy only runtime/assets from a trusted source into this new directory; do not copy state, logs, passwords, or .env files."
    }
  }
}

function SelectModelEnv {
  if ($MailCommand -ne 'smart-start') { return $EnvFile }
  if (-not $EnvFile) { $EnvFile = Read-Host 'Authorized external .env path for model/optional voice (contents are never copied)' }
  if ([string]::IsNullOrWhiteSpace($EnvFile) -or -not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    throw 'Smart mail entry requires an existing authorized .env path.'
  }
  $EnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
  return $EnvFile
}

$LabRoot = SelectLabRoot
$HostRoot = SelectHostRoot
AssertPreparedLab
$EnvFile = SelectModelEnv
$HostPort = SelectPort 'Host' $HostPort 16890
$SmtpPort = SelectPort 'SMTP' $SmtpPort 16725
$ImapPort = SelectPort 'IMAP' $ImapPort 16743
$HttpPort = SelectPort 'Roundcube HTTP' $HttpPort 16780
AssertPorts $HostPort $SmtpPort $ImapPort $HttpPort

$drillParameters = @{
  Command = $MailCommand
  HostRoot = $HostRoot
  LabRoot = $LabRoot
  HostPort = $HostPort
  SmtpPort = $SmtpPort
  ImapPort = $ImapPort
  HttpPort = $HttpPort
}
if ($MailCommand -eq 'start' -or $NoOpen) { $drillParameters.NoOpen = $true }
elseif ($MailCommand -eq 'smart-start') { $drillParameters.Open = $true }
if ($EnvFile) { $drillParameters.EnvFile = $EnvFile }
if ($RequireVoice) { $drillParameters.RequireVoice = $true }

if ($MailCommand -eq 'health') {
  $healthOutput = @(& $drill @drillParameters 2>&1)
  $healthOutput | ForEach-Object { Write-Output $_ }
  $healthExit = $LASTEXITCODE
  if ($healthExit -eq 0) {
    try {
      $health = (($healthOutput | ForEach-Object { [string]$_ }) -join "`n") | ConvertFrom-Json
      if ($health.ok -ne $true) { $healthExit = 2 }
    } catch {}
  }
  exit $healthExit
}

& $drill @drillParameters
exit $LASTEXITCODE
