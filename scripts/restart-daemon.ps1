# restart-daemon.ps1: register BionDaemon as an interactive task (install-daemon.ps1), restart it, and prove both.
# Run it from an ordinary terminal on the desktop, never from a daemon-launched round: that round runs inside the daemon and would
# be killed. It refuses while any wake is running. -Check only says what it would do.
param([switch]$Check, [string]$TestLine = '[kov3] test line: the daemon now runs on the desktop. No reply needed.')
$repo = Split-Path -Parent $PSScriptRoot
$task = 'BionDaemon'
$beat = Join-Path $repo '.bion\daemon\heartbeat.json'
function LogonType { (Get-ScheduledTask $task -ErrorAction SilentlyContinue).Principal.LogonType }

$busy = @()
foreach ($f in Get-ChildItem (Join-Path $repo '.bion\state') -Filter '*.wake.json') {
  $run = (Get-Content $f.FullName -Raw | ConvertFrom-Json).run
  if ($run -and (Get-Process -Id $run.pid -ErrorAction SilentlyContinue)) { $busy += "$($f.Name -replace '\.wake\.json$') (pid $($run.pid), since $($run.startedAt))" }
}
$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
Write-Output "logon type now: $(LogonType); this terminal: session $session; wakes running: $(if ($busy) { $busy -join ', ' } else { 'none' })"
if ($busy) { Write-Output 'STOP: a round is running and a restart would kill it. Run this again when it has ended.'; exit 1 }
if ($session -eq 0) { Write-Output 'STOP: run this on the desktop.'; exit 1 }
if ($Check) { Write-Output "would register $task as interactive, restart it and type one test line into the Claude window"; exit 0 }

# register first: if Windows refuses, the running daemon is left as it is
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-daemon.ps1')
if ($LASTEXITCODE -ne 0) { Write-Output 'STOP: not registered, daemon untouched. Run this again from a terminal opened as administrator.'; exit 1 }
$began = Get-Date
& (Join-Path $PSScriptRoot 'stop-daemon.ps1')
if (-not $?) { Write-Output 'STOP: the old daemon is still running.'; exit 1 }
schtasks /run /tn $task | Out-Null
$alive = $false
for ($i = 0; $i -lt 45 -and -not $alive; $i++) {
  Start-Sleep -Seconds 2
  if ((Test-Path $beat) -and (Get-Item $beat).LastWriteTime -gt $began) {
    $p = Get-Process -Id (Get-Content $beat -Raw | ConvertFrom-Json).pid -ErrorAction SilentlyContinue
    $alive = $p -and $p.StartTime -gt $began
  }
}
if (-not $alive) { Write-Output "FAILED: no heartbeat from the new daemon in 90 s. See $repo\.bion\daemon\daemon.log"; exit 1 }
Write-Output "daemon running: pid $($p.Id), session $($p.SessionId); logon type: $(LogonType)"
& powershell -NoProfile -ExecutionPolicy Bypass -STA -File (Join-Path $PSScriptRoot 'live-notify.ps1') -Text $TestLine -Attempts 3 -Log (Join-Path $repo '.bion\state\live-notify.log')
if ($LASTEXITCODE -ne 0) { Write-Output 'The daemon is fine; the typed test line did not go through (reason above).' }
