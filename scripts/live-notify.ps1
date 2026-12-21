# live-notify.ps1: type a line into the Claude Desktop app's prompt box and press Send.
# This is the only signal that reaches Desktop (and Forces) at once; mail alone waits for a poll.
# Called by `bion mail send` after EVERY content mail to desktop/desktop2/desktop3/desktop4. Retries until it sends;
# exits 1 (loudly) if every attempt failed, so the sender knows Desktop was NOT told.
# usage: powershell -NoProfile -ExecutionPolicy Bypass -STA -File live-notify.ps1 (-Text "<line>" | -TextFile <path>) [-Attempts 12] [-DelayMs 5000] [-Log <path>]
param(
  [string]$Text = '',
  [string]$TextFile = '',
  [int]$Attempts = 12,
  [int]$DelayMs = 5000,
  [string]$Log = ''
)
$ErrorActionPreference = 'Stop'
function Say([string]$m) {
  Write-Output $m
  if ($Log) { try { Add-Content -Path $Log -Value ("{0} {1}" -f (Get-Date -Format o), $m) -Encoding utf8 } catch {} }
}
trap { Say "live-notify crashed: $($_.Exception.Message)"; exit 1 }
# -TextFile: the background path (via cmd start) passes the line in a file so cmd never parses it
if ($TextFile) { $Text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8).Trim(); Remove-Item -LiteralPath $TextFile -ErrorAction SilentlyContinue }
if (-not $Text) { Say 'live-notify: no text'; exit 1 }
# Windows session 0 (a task that runs "whether or not the user is logged on", and everything it starts) has no desktop: the
# Claude window can never be found from there. Say so at once instead of 12 blind attempts; the phone push is the leg that works.
if ([System.Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { Say "LIVE-NOTIFY FAILED: session 0 has no desktop, Desktop was NOT told: $Text"; exit 1 }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$PC = [System.Windows.Automation.PropertyCondition]

function Find-ClaudeWindow {
  # The Desktop app titles its window "<conversation name> - Claude" once a conversation has a name
  # (e.g. "DCL game handoff 2 - Claude"), so an exact "Claude" match misses it (15 Dec 2026: every
  # notify failed this way). Accept "Claude" or "... - Claude" / "... <em dash> Claude" from the claude process,
  # and prefer the window that actually holds the prompt box.
  $procs = Get-Process -Name claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  $named = @()
  foreach ($p in $procs) {
    $w = $AE::FromHandle($p.MainWindowHandle)
    if ($w -and ($w.Current.Name -eq 'Claude' -or $w.Current.Name -match ' [-\u2014] Claude$')) { $named += $w }
  }
  foreach ($w in $named) {
    if (Find-ByName $w 'Write your prompt to Claude' ([System.Windows.Automation.ControlType]::Edit)) { return $w }
  }
  if ($named.Count -gt 0) { return $named[0] }
  return $null
}

function Find-ByName($root, [string]$name, $ctype) {
  $c1 = New-Object $PC($AE::NameProperty, $name)
  $c2 = New-Object $PC($AE::ControlTypeProperty, $ctype)
  $and = New-Object System.Windows.Automation.AndCondition($c1, $c2)
  return $root.FindFirst($TS::Descendants, $and)
}

for ($i = 1; $i -le $Attempts; $i++) {
  try {
    $win = Find-ClaudeWindow
    if (-not $win) { throw 'Claude window not found' }
    $box = Find-ByName $win 'Write your prompt to Claude' ([System.Windows.Automation.ControlType]::Edit)
    if (-not $box) { throw 'prompt box not found' }
    # never overwrite a draft Forces is typing: wait until the box is empty
    $vp = $null; try { $vp = $box.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) } catch {}
    if ($vp -and $vp.Current.Value.Trim().Length -gt 0) { throw 'prompt box has text in it (Forces typing?)' }
    $box.SetFocus()
    Start-Sleep -Milliseconds 300
    # paste through the clipboard (reliable for long text), then restore what was there
    $old = $null; try { $old = [System.Windows.Forms.Clipboard]::GetText() } catch {}
    [System.Windows.Forms.Clipboard]::SetText($Text)
    [System.Windows.Forms.SendKeys]::SendWait('^a')
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 400
    if ($old) { try { [System.Windows.Forms.Clipboard]::SetText($old) } catch {} }
    $send = Find-ByName $win 'Send message' ([System.Windows.Automation.ControlType]::Button)
    if (-not $send) { throw 'Send button not found (text not pasted?)' }
    $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    Start-Sleep -Milliseconds 800
    # proof: the Send button is gone or the box is empty once the message left
    $after = Find-ByName $win 'Send message' ([System.Windows.Automation.ControlType]::Button)
    if ($after -and $after.Current.IsEnabled) { throw 'Send button still active after click' }
    Say "live-notify sent (attempt $i): $Text"
    exit 0
  } catch {
    Say "live-notify attempt $i/$Attempts failed: $($_.Exception.Message)"
    if ($i -lt $Attempts) { Start-Sleep -Milliseconds $DelayMs }
  }
}
Say "LIVE-NOTIFY FAILED after $Attempts attempts: Desktop was NOT told: $Text"
exit 1
