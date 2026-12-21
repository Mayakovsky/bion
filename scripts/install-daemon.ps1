# install-daemon.ps1 — register the Bion daemon as a NON-ADMIN scheduled task that starts at logon.
#
# Chosen mechanism (E1): a user-context Scheduled Task with an AtLogOn trigger. This needs no admin
# (nssm/sc would), and restarts Bion across logout/restart on the next logon. Local-while-machine-is-up
# is the accepted posture (always-on relocation still deferred, Q4).
#
# ONE task is sufficient: the daemon ensures the :5433 cluster is up on start
# (start-if-down + connect with backoff), so there is no cross-task ordering to sequence.
#
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-daemon.ps1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node).Source
$taskName = 'BionDaemon'

# Launch through run-daemon.ps1 so the task's stdout+stderr are tee'd to .bion/daemon/daemon.log
# (Task Scheduler otherwise discards them). The wrapper invokes node --import tsx daemon.ts.
$psExe = (Get-Command powershell).Source
$wrapper = Join-Path $repo 'scripts\run-daemon.ps1'
# Through conhost: started directly, a hidden PowerShell still opens a Windows Terminal window, and closing that would stop the daemon.
$action = New-ScheduledTaskAction -Execute conhost.exe `
  -Argument "`"$psExe`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$wrapper`"" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
# Interactive: the daemon runs on the logged-in desktop, where the typed notify can find the Claude window. The live task had drifted
# to a stored password, which Windows runs in session 0 with no desktop (21 Dec 2026).
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

try {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Write-Output "[install-daemon] registered scheduled task '$taskName' (AtLogOn, user=$env:USERNAME)"
  Write-Output "[install-daemon] start now with:  schtasks /run /tn $taskName"
} catch {
  Write-Output "[install-daemon] HALT: could not register the task without elevation: $($_.Exception.Message)"
  Write-Output "[install-daemon] Missing prerequisite -> Forces performs a one-time task registration, then Kov resumes."
  exit 1
}
