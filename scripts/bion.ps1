# bion.ps1 — thin `bion <verb>` shim for PowerShell, any working directory. Prefer bion.cmd on PATH
# (scripts/install-bion-cli.sh); this stays for callers of `powershell -File scripts\bion.ps1 status`.
param([Parameter(Position = 0)][string]$Command = 'status', [Parameter(ValueFromRemainingArguments = $true)]$Rest)
$repo = Split-Path -Parent $PSScriptRoot
$map = @{ mail = 'mail'; state = 'state'; gate = 'gate'; status = 'status'; task = 'task'; cost = 'cost'; watch = 'watch'; 'auto-report' = 'autoReport'; 'check-heartbeat' = 'checkHeartbeat'; hook = 'hook' }
if (-not $map.ContainsKey($Command)) { Write-Output "unknown command '$Command' (known: $($map.Keys -join ', '))"; exit 2 }
& node (Join-Path $repo 'node_modules\tsx\dist\cli.mjs') (Join-Path $repo "src\cli\$($map[$Command]).ts") @Rest
exit $LASTEXITCODE
