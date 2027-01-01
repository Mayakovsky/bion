# install-consoles.ps1: the tasks that put the viewer consoles on the desktop (Forces, 21 Dec 2026): BionConsole-kov, -kov2, -kov3
# and -kov4. No trigger: the daemon runs them when a round starts, and the window closes 5 minutes after it. Tasks, because they reach
# the desktop from any session, and restarting the daemon leaves the windows alone.
# Remove: Get-ScheduledTask BionConsole* | Unregister-ScheduledTask -Confirm:$false
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
function Action([string]$more) {
  New-ScheduledTaskAction -Execute conhost.exe -WorkingDirectory $repo `
    -Argument "`"$((Get-Command powershell).Source)`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'open-consoles.ps1')`" $more"
}
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
# A task made from an elevated console can only be changed from one: what is refused is named, never reported as done
$refused = @()
foreach ($a in 'kov', 'kov2', 'kov3', 'kov4') {
  try { Register-ScheduledTask -TaskName "BionConsole-$a" -Action (Action "-Agents $a -Once") -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null; Write-Output "[install-consoles] BionConsole-$a registered" }
  catch { $refused += "BionConsole-$a not registered anew" }
}
# kov3's old standing window, opened only at logon: once closed it stayed closed (Forces, 1 Jan 2027)
if (Get-ScheduledTask BionConsoles -ErrorAction SilentlyContinue) {
  try { Unregister-ScheduledTask BionConsoles -Confirm:$false -ErrorAction Stop } catch { $refused += 'BionConsoles (old, at logon) not removed' }
}
if ($refused) { Write-Output "[install-consoles] refused: $($refused -join '; '). Run this from an elevated PowerShell."; exit 1 }
Write-Output '[install-consoles] done. Open one now: schtasks /run /tn BionConsole-kov3'
