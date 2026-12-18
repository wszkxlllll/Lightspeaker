param(
  [string]$OutputRoot = 'E:\Lightspeaker-Preview',
  [string]$VersionLabel = '',
  [Parameter(Mandatory = $true)][string]$NodeRuntime,
  [string]$SourceCommit = '',
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$nodePath = (Resolve-Path -LiteralPath $NodeRuntime).Path
if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw "Node runtime not found: $NodeRuntime" }
New-Item -ItemType Directory -Force -Path $OutputRoot | Out-Null
$version = if ($VersionLabel) { $VersionLabel } else { "preview-$(Get-Date -Format 'yyyyMMdd-HHmmss')" }
$target = Join-Path (Resolve-Path -LiteralPath $OutputRoot).Path $version
if (Test-Path -LiteralPath $target) { throw "Refusing to overwrite existing preview directory: $target" }
$nodeVersion = (& $nodePath --version).Trim()
if ($nodeVersion -notmatch '^v24\.') { throw "Portable package requires Node 24, found $nodeVersion" }

$oldProxy = $env:NODE_USE_ENV_PROXY
try {
  $env:NODE_USE_ENV_PROXY = if ($oldProxy) { $oldProxy } else { '1' }
  if (-not $SkipBuild) {
    & $nodePath (Join-Path $repoRoot 'node_modules/typescript/bin/tsc') '-p' (Join-Path $repoRoot 'tsconfig.json')
    if ($LASTEXITCODE -ne 0) { throw "TypeScript build failed; use -SkipBuild only for a clearly marked design preview" }
  }
} finally {
  if ($null -eq $oldProxy) { Remove-Item Env:NODE_USE_ENV_PROXY -ErrorAction SilentlyContinue } else { $env:NODE_USE_ENV_PROXY = $oldProxy }
}

New-Item -ItemType Directory -Force -Path $target, (Join-Path $target 'runtime/node'), (Join-Path $target 'scripts'), (Join-Path $target 'config'), (Join-Path $target 'data'), (Join-Path $target 'run') | Out-Null
Copy-Item -LiteralPath $nodePath -Destination (Join-Path $target 'runtime/node/node.exe')

$distSource = Join-Path $repoRoot 'dist'
if (-not (Test-Path -LiteralPath $distSource)) { throw 'dist directory is missing' }
Get-ChildItem -LiteralPath $distSource -Recurse -File -Filter '*.js' | ForEach-Object {
  $relative = $_.FullName.Substring($distSource.Length).TrimStart('\','/')
  $destination = Join-Path $target (Join-Path 'dist' $relative)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
  Copy-Item -LiteralPath $_.FullName -Destination $destination
}
Copy-Item -LiteralPath (Join-Path $repoRoot 'web') -Destination (Join-Path $target 'web') -Recurse
Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts/portable-launch.cjs') -Destination (Join-Path $target 'scripts/portable-launch.cjs')
Copy-Item -LiteralPath (Join-Path $repoRoot 'scripts/run-host.cjs') -Destination (Join-Path $target 'scripts/run-host.cjs')
$phoneAccessSource = Join-Path $repoRoot 'scripts/phone-access'
if (Test-Path -LiteralPath $phoneAccessSource) {
  $phoneAccessTarget = Join-Path $target 'scripts/phone-access'
  New-Item -ItemType Directory -Force -Path $phoneAccessTarget | Out-Null
  foreach ($phoneFile in @('README.md', 'check.mjs', 'open-loopback.cmd', 'phone-wizard.cmd', 'phone-wizard.ps1')) {
    $source = Join-Path $phoneAccessSource $phoneFile
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $phoneAccessTarget $phoneFile) }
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
  'scripts/mail-lab/README.md'
)
foreach ($relative in $mailPortableFiles) {
  $source = Join-Path $repoRoot ($relative -replace '/', '\')
  if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing portable mail-lab source: $relative" }
  $destination = Join-Path $target ($relative -replace '/', '\')
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
  Copy-Item -LiteralPath $source -Destination $destination
}

$cmdTemplate = @"
@echo off
setlocal
set "ROOT=%~dp0"
set "NODE=%ROOT%runtime\node\node.exe"
if not exist "%NODE%" (
  echo Missing portable Node24: %NODE%
  exit /b 1
)
"%NODE%" "%ROOT%scripts\portable-launch.cjs" {0}
exit /b %ERRORLEVEL%
"@
foreach ($commandName in @('setup','check','start','core','stop','restart')) {
  [IO.File]::WriteAllText((Join-Path $target "$commandName.cmd"), ($cmdTemplate -f $commandName), [Text.UTF8Encoding]::new($false))
}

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
  firstUse = 'setup.cmd'
  start = 'start.cmd'
  stop = 'stop.cmd'
  restart = 'restart.cmd'
  check = 'check.cmd'
  generatedAt = (Get-Date).ToUniversalTime().ToString('o')
}
[IO.File]::WriteAllText((Join-Path $target 'PACKAGE-MANIFEST.json'), ($manifest | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
$guide = @"
Lightspeaker V2 portable preview

First use: double-click setup.cmd, choose an existing .env file, and enter the target page URL and optional model name. Enter b to open the Windows file picker, or press Enter to keep the saved path. Only the .env path is saved; secret contents are never copied.
Normal computer use: double-click start.cmd. After a successful start it opens /manage with an isolated Edge profile. Use check.cmd for diagnostics, stop.cmd to close, restart.cmd to reopen, and core.cmd for the driver-free smoke check.

1. Double-click setup.cmd once. Choose an existing .env file with the Windows file picker by entering b, or press Enter to keep the saved path. It saves only the path, the target page URL and an optional model name; it never copies .env contents or prints a secret.
2. Double-click start.cmd for the normal computer-local Host. The /manage page is opened with an isolated Edge profile under run/manage-profile; it does not use your default browser profile.
3. Double-click check.cmd for portable Node24, Edge, runtime/config and health diagnostics. A missing Edge is reported as a warning because browser execution and automatic /manage opening then cannot work; core.cmd can still run its driver-free smoke check.
4. Double-click stop.cmd to close only the Host process registered by this package. restart.cmd closes and starts it again. Existing business changes are not rolled back by closing.
5. core.cmd runs the driver-free task/storage smoke entry.

The package uses only runtime/node/node.exe. npm, the source repository, and DeskLatch are not runtime prerequisites.
The selected .env path is private local configuration: it may contain the model/provider settings and, when voice is enabled, the ASR endpoint/model and its credential. The package stores only that path and never copies or prints the .env contents. Keep ASR credentials in the user-owned .env; an absent ASR configuration is reported as an actionable setup warning.
The default listener is local-only HTTP. On the same computer, open the printed http://127.0.0.1:<port>/phone (or let /manage generate a pairing link); no certificate is needed for this loopback path. A real phone must use the separately configured LAN HTTPS entry, with a user-owned certificate whose SAN covers the exact private address. Never ignore a phone TLS warning, copy the private key to the phone, install a certificate automatically, or expose the service publicly.
In LAN HTTPS mode the phone listener and the computer management page are deliberately separate: the phone uses https://<private-host>:<port>/phone, while the computer page uses http://127.0.0.1:<port+1>/manage. The actual addresses are printed by start.cmd and check.cmd.
The package includes scripts/phone-access/check.mjs for checking a public certificate fingerprint, validity and SAN with the bundled Node runtime, plus phone-wizard.cmd for an interactive LAN HTTPS certificate check and start. The wizard never copies or prints private-key contents, installs certificates, changes firewall/router settings, or generates certificates. Use open-loopback.cmd for a computer-only fallback.
For the optional isolated local mailbox, the package includes scripts/mail-lab/README.md and the listed mail-lab controls. It does not include Java, PHP, Roundcube, GreenMail, passwords or mail state; point MAIL_LAB_ROOT at a separately prepared E: directory, then use start.cmd, health.cmd, reset.cmd and stop.cmd. The mail lab is loopback-only and never represents external mail delivery.
The package does not contain an external mailbox, mail account, credentials or test logs. Mail verification is available only when the user separately starts the isolated local mail lab and points the selected .env settings at it; do not use a real account for the preview.
"@
[IO.File]::WriteAllText((Join-Path $target 'FIRST-USE.txt'), $guide, [Text.UTF8Encoding]::new($false))
Write-Output "PREVIEW_PACKAGE=$target"
Write-Output "PREVIEW_NODE=$nodeVersion"
Write-Output "PREVIEW_BUILD_VERIFIED=$(-not $SkipBuild)"
