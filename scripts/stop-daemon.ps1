# stop-daemon.ps1: end the BionDaemon task and the daemon itself. Ending the task alone can leave the daemon's node process alive,
# and a new daemon then refuses to start beside it. Any wake it launched is stopped with it: restart-daemon.ps1 checks for that first.
$pidFile = Join-Path (Split-Path -Parent $PSScriptRoot) '.bion\daemon\daemon.pid'
$old = if (Test-Path $pidFile) { (Get-Content $pidFile -Raw).Trim() }
schtasks /end /tn BionDaemon 2>$null | Out-Null
for ($i = 0; $old -and $i -lt 10; $i++) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$old"
  if (-not $p -or $p.CommandLine -notmatch 'daemon\.ts') { break } # gone, or the number now belongs to something else
  if ($i -eq 2) { taskkill /PID $old /T /F | Out-Null }
  Start-Sleep -Seconds 1
}
if ($i -ge 10) { Write-Output "[stop-daemon] daemon pid $old is still running"; exit 1 }
Write-Output '[stop-daemon] stopped'
exit 0
