# live-notify.ps1: type a line into the Claude Desktop app's prompt box and press Send.
# This is the only signal that reaches Desktop (and Forces) at once; mail alone waits for a poll.
# Called by `bion mail send` after EVERY mail to desktop/desktop2. Retries until it sends;
# exits 1 (loudly) if every attempt failed, so the sender knows Desktop was NOT told.
# usage: powershell -NoProfile -ExecutionPolicy Bypass -File live-notify.ps1 -Text "<line>" [-Attempts 12] [-DelayMs 5000]
param(
  [Parameter(Mandatory = $true)][string]$Text,
  [int]$Attempts = 12,
  [int]$DelayMs = 5000
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$PC = [System.Windows.Automation.PropertyCondition]

function Find-ClaudeWindow {
  $procs = Get-Process -Name claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  foreach ($p in $procs) {
    $w = $AE::FromHandle($p.MainWindowHandle)
    if ($w -and $w.Current.Name -eq 'Claude') { return $w }
  }
  # fallback: any top-level window named exactly "Claude"
  $cond = New-Object $PC($AE::NameProperty, 'Claude')
  return $AE::RootElement.FindFirst($TS::Children, $cond)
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
    Write-Output "live-notify sent (attempt $i)"
    exit 0
  } catch {
    Write-Output "live-notify attempt $i/$Attempts failed: $($_.Exception.Message)"
    if ($i -lt $Attempts) { Start-Sleep -Milliseconds $DelayMs }
  }
}
Write-Output "LIVE-NOTIFY FAILED after $Attempts attempts: Desktop was NOT told."
exit 1
