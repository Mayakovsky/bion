# open-consoles.ps1: viewer consoles (`bion watch <agent>`), standing, or with -Once for one round: that one closes 5 minutes after the round ends. Opens only those not already open, so it is safe
# to run again. Needs the logged-in desktop: run it there, or through a BionConsole-<agent> task (install-consoles.ps1).
param([string[]]$Agents = @('kov3'), [switch]$Once)
$repo = Split-Path -Parent $PSScriptRoot
if ([System.Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { Write-Output 'open-consoles: session 0 has no desktop; use: schtasks /run /tn BionConsole-<agent>'; exit 1 }
$node = (Get-Command node).Source
# A viewer needs no secret: drop tokens, keys and passwords (same names as isSessionSecret in src/daemon/wake.ts) before the windows inherit them (ruling ef2c4af3)
Get-ChildItem env: | Where-Object { $_.Name -match '(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|_PAT)$' -and $_.Name -ne 'CLAUDE_CODE_OAUTH_TOKEN' } | ForEach-Object { Remove-Item -LiteralPath "env:$($_.Name)" }
$watch = Join-Path $repo 'src\cli\watch.ts'
$open = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object { $_.CommandLine })
foreach ($a in $Agents) {
  if ($open | Where-Object { $_ -match "watch\.ts`"?\s+$a(\s|$)" }) { Write-Output "$a already open"; continue }
  # conhost: a window of its own, whatever the default terminal is
  Start-Process conhost.exe -ArgumentList "`"$node`" --import tsx `"$watch`" $a$(if ($Once) { ' --once' })" -WorkingDirectory $repo
  Write-Output "$a opened"
}
