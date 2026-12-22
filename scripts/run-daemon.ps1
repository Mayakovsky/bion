# run-daemon.ps1 — task wrapper: launch the daemon and TEE stdout+stderr to a rotating, size-capped
# log so a task-launched failure is observable (Task Scheduler discards a task's stdout/stderr).
# The scheduled task runs THIS instead of node directly (see install-daemon.ps1).
#
# A daemon that ends with an error is started again here, up to 3 times, a minute apart; the wrapper then exits with node's code.
# The task's own RestartCount cannot do it: the task starts this through conhost.exe (no window), and conhost always exits 0, so
# Task Scheduler never sees a failure (measured 22 Dec 2026; started directly, exit 1 is retried). After the last try the
# heartbeat checker takes over (src/cli/checkHeartbeat.ts).
# The parameters are for the test (test/run_daemon_wrapper.test.ts).
param([string]$Script, [string]$LogDir, [string]$Task = 'BionDaemon', [int]$Retries = 3, [int]$WaitSeconds = 60)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
if (-not $Script) { $Script = Join-Path $repo 'src\daemon\daemon.ts' }
if (-not $LogDir) { $LogDir = Join-Path $repo '.bion\daemon' }
$log = Join-Path $LogDir 'daemon.log'
New-Item -ItemType Directory -Force $LogDir | Out-Null

# rotate if over ~5MB (keep one previous)
if ((Test-Path $log) -and ((Get-Item $log).Length -gt 5MB)) { Move-Item -Force $log "$log.1" }

$node = (Get-Command node).Source
for ($try = 0; ; $try++) {
  Add-Content -Path $log -Value "=== run-daemon.ps1 launch $(Get-Date -Format o) cwd=$($PWD.Path) ==="
  $began = Get-Date
  # cmd merges stdout+stderr cleanly for a native exe (append). The daemon is cwd-independent (env fix).
  & cmd /c "`"$node`" --import tsx `"$Script`" >> `"$log`" 2>&1"
  $code = $LASTEXITCODE
  Add-Content -Path $log -Value "=== node exited code=$code at $(Get-Date -Format o) ==="
  if ($code -eq 0) { break }
  if (((Get-Date) - $began).TotalMinutes -gt 10) { $try = 0 } # it had been running: a new failure, not the same one again
  if ($try -ge $Retries) { Add-Content -Path $log -Value "=== giving up after $Retries retries; the heartbeat checker takes over ==="; break }
  Start-Sleep -Seconds $WaitSeconds
  # stopped on purpose meanwhile (stop-daemon.ps1 ends the task, which can leave this wrapper alive)
  if ($Task -and (Get-ScheduledTask $Task -ErrorAction SilentlyContinue).State -ne 'Running') { Add-Content -Path $log -Value "=== task $Task was stopped, not retrying ==="; break }
}
exit $code
