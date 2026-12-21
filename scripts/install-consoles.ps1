# install-consoles.ps1: the BionConsoles task opens the viewer consoles at logon, on the desktop. It is separate from the daemon:
# restarting either leaves the other alone. Remove: Unregister-ScheduledTask -TaskName BionConsoles -Confirm:$false
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$action = New-ScheduledTaskAction -Execute (Get-Command powershell).Source -WorkingDirectory $repo `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'open-consoles.ps1')`""
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'BionConsoles' -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) `
  -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "[install-consoles] BionConsoles registered: at logon, $((Get-ScheduledTask BionConsoles).Principal.LogonType). Open now: schtasks /run /tn BionConsoles"
