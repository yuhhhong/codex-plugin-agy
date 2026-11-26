param(
  [switch]$Link,
  [switch]$Uninstall,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ExtraArgs
)

$ErrorActionPreference = 'Stop'

$nodeBin = $null
$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if ($nodeCmd) {
  $nodeBin = $nodeCmd.Source
} else {
  $appData = [Environment]::GetFolderPath('ApplicationData')
  $embeddedNode = Join-Path $appData 'Antigravity\bin\agy-node.cmd'
  if (Test-Path -LiteralPath $embeddedNode) {
    $nodeBin = $embeddedNode
  }
}

if (-not $nodeBin) {
  throw 'Node.js 18.18+ is required. Install Node.js or launch Antigravity first.'
}

$forwardArgs = @()
if ($Link) {
  $forwardArgs += '--link'
}
if ($Uninstall) {
  $forwardArgs += '--uninstall'
}
if ($ExtraArgs) {
  $forwardArgs += $ExtraArgs
}

& $nodeBin (Join-Path $PSScriptRoot 'scripts\install.mjs') @forwardArgs
exit $LASTEXITCODE
