# install-consoles.ps1: the tasks that put the viewer consoles on the desktop (Forces, 21 Dec 2026). BionConsoles: kov3's standing one,
# at logon. BionConsole-kov, -kov2 and -kov4: no trigger; the daemon runs them when a round starts, and the window closes with the
# round. Tasks, because they reach the desktop from any session, and restarting the daemon leaves the windows alone.
# Remove: Get-ScheduledTask BionConsole* | Unregister-ScheduledTask -Confirm:$false
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
function Action([string]$more) {
  New-ScheduledTaskAction -Execute conhost.exe -WorkingDirectory $repo `
    -Argument "`"$((Get-Command powershell).Source)`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'open-consoles.ps1')`" $more"
}
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'BionConsoles' -Action (Action '-Agents kov3') -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) `
  -Principal $principal -Settings $settings -Force | Out-Null
foreach ($a in 'kov', 'kov2', 'kov4') {
  Register-ScheduledTask -TaskName "BionConsole-$a" -Action (Action "-Agents $a -Once") -Principal $principal -Settings $settings -Force | Out-Null
}
Write-Output "[install-consoles] BionConsoles registered (at logon), BionConsole-kov, -kov2 and -kov4 (on demand): $((Get-ScheduledTask BionConsoles).Principal.LogonType). Open now: schtasks /run /tn BionConsoles"
