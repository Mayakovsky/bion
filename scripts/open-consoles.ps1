# open-consoles.ps1: one standing viewer console per Kov (`bion watch <agent>`). Opens only those not already open, so it is safe
# to run again. Needs the logged-in desktop: run it there, or through the BionConsoles task (install-consoles.ps1).
param([string[]]$Agents = @('kov', 'kov2', 'kov3'))
$repo = Split-Path -Parent $PSScriptRoot
if ([System.Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { Write-Output 'open-consoles: session 0 has no desktop; use: schtasks /run /tn BionConsoles'; exit 1 }
$node = (Get-Command node).Source
$watch = Join-Path $repo 'src\cli\watch.ts'
$open = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object { $_.CommandLine })
foreach ($a in $Agents) {
  if ($open | Where-Object { $_ -match "watch\.ts`"?\s+$a\s*$" }) { Write-Output "$a already open"; continue }
  # conhost: a window of its own, whatever the default terminal is
  Start-Process conhost.exe -ArgumentList "`"$node`" --import tsx `"$watch`" $a" -WorkingDirectory $repo
  Write-Output "$a opened"
}
