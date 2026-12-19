$scriptDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
$productDirectory = Split-Path -Parent $scriptDirectory
$candidateRuntimes = @(
  (Join-Path $productDirectory 'runtime\node\node.exe'),
  (Join-Path $productDirectory 'runtime\node\node-v24.22.3-win-x64\node.exe')
)
$nodePath = $null
foreach ($candidate in $candidateRuntimes) {
  if (Test-Path -LiteralPath $candidate) {
    $nodePath = $candidate
    break
  }
}
if (-not $nodePath) {
  $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($nodeCommand) { $nodePath = $nodeCommand.Source }
}
if (-not $nodePath) {
  Write-Error '找不到 Node 24。请把受支持的 Node runtime 放在产品包 runtime\node 下，或在当前会话提供 node.exe。'
  exit 1
}
& $nodePath (Join-Path $scriptDirectory 'start.cjs') @args
exit $LASTEXITCODE
