$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$productDirectory = Split-Path -Parent (Split-Path -Parent $scriptDirectory)
$candidates = @(
  (Join-Path $productDirectory 'runtime\node\node.exe'),
  (Join-Path $productDirectory 'runtime\node\node-v24.22.3-win-x64\node.exe')
)
$nodePath = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $nodePath) {
  $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($nodeCommand) { $nodePath = $nodeCommand.Source }
}
if (-not $nodePath) { Write-Error '找不到受支持的 Node runtime。'; exit 1 }
& $nodePath (Join-Path $scriptDirectory 'preflight.mjs') @args
exit $LASTEXITCODE
