# live-notify.ps1: type a line into the Claude Desktop app's prompt box and press Send.
# This is the only signal that reaches Desktop (and Forces) at once; mail alone waits for a poll.
# Called by `bion mail send` after EVERY content mail to desktop/desktop2/desktop3/desktop4. Retries until it sends;
# exits 1 (loudly) if every attempt failed, so the sender knows Desktop was NOT told; exits 4 at once when the screen is locked or a
# screensaver with sign-in runs: Windows then refuses simulated keys ("Access is denied"), and the daemon types the line after the unlock
# (src/notify/delivery.ts). A plain screensaver is only burn protection: it is ended with a mouse movement and the line typed at once (Forces, 25 Dec 2026). -InputDesktop is for the test: the name to believe instead of asking Windows.
# usage: powershell -NoProfile -ExecutionPolicy Bypass -STA -File live-notify.ps1 (-Text "<line>" | -TextFile <path>) [-Attempts 12] [-DelayMs 5000] [-Log <path>] [-DraftState <path>]
# -ChatFile: a file with the title of the one conversation to type into (chat-pin.ps1). Any other conversation open: exit 5, nothing typed.
# -DraftState: where the abandoned-draft rule (draft-rule.ps1) keeps its clock. Without it, text in the box always holds the line.
param(
  [string]$Text = '',
  [string]$TextFile = '',
  [int]$Attempts = 12,
  [int]$DelayMs = 5000,
  [string]$Log = '',
  [string]$DraftState = '',
  [string]$ChatFile = '',
  [string]$InputDesktop = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'draft-rule.ps1')
. (Join-Path $PSScriptRoot 'chat-pin.ps1')
. (Join-Path $PSScriptRoot 'page-wake.ps1')
if (-not $ChatFile) { $ChatFile = Join-Path (Split-Path -Parent $PSScriptRoot) '.bion\state\chat-title.txt' } # a daemon started before the pin existed does not pass it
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
# The desktop that gets the keyboard now: 'Default' in normal use, 'Screen-saver' under a screensaver. A locked PC shows 'Winlogon' (not even
# openable from here) only for a moment: the lock screen's cover is a window on 'Default' (tested 25 Dec 2026), so LogonUI running in this session decides.
function Get-InputDesktop {
  if ($InputDesktop) { return $InputDesktop }
  if ($env:BION_TEST_INPUT_DESKTOP) { return $env:BION_TEST_INPUT_DESKTOP } # a drill of the whole chain, without locking anyone's screen
  $me = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
  if (Get-Process -Name LogonUI -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $me }) { return 'Winlogon' }
  if (-not ('BionDesk' -as [type])) {
    Add-Type 'using System; using System.Text; using System.Runtime.InteropServices; public class BionDesk {
      [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint f, bool i, uint a);
      [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
      [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr h, int n, StringBuilder s, int l, out int r);
      public static string Name() { IntPtr h = OpenInputDesktop(0, false, 1); if (h == IntPtr.Zero) return "Winlogon";
        var s = new StringBuilder(256); int r; GetUserObjectInformationW(h, 2, s, 512, out r); CloseDesktop(h); return s.ToString(); } }'
  }
  return [BionDesk]::Name()
}
# Does ending the screensaver ask for a sign-in? The policy wins over the user's setting; anything unreadable counts as yes.
function Test-SaverSecure {
  if ($InputDesktop -or $env:BION_TEST_INPUT_DESKTOP) { return $env:BION_TEST_SAVER_SECURE -eq '1' }
  try {
    $policy = (Get-ItemProperty 'HKCU:\Software\Policies\Microsoft\Windows\Control Panel\Desktop' -ErrorAction SilentlyContinue).ScreenSaverIsSecure
    if ($null -ne $policy) { return "$policy" -ne '0' }
    return "$((Get-ItemProperty 'HKCU:\Control Panel\Desktop').ScreenSaverIsSecure)" -ne '0'
  } catch { return $true }
}
# End a plain screensaver: move the mouse on its own desktop, where the input goes, until the normal desktop is back. No click, no key.
function Stop-Saver {
  if ($InputDesktop -or $env:BION_TEST_INPUT_DESKTOP) { return } # a test never touches the real screen
  if (-not ('BionSaver' -as [type])) {
    Add-Type 'using System; using System.Threading; using System.Runtime.InteropServices; public class BionSaver {
      [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint f, bool i, uint a);
      [DllImport("user32.dll", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr h);
      [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
      public static void Nudge() { var t = new Thread(() => { IntPtr h = OpenInputDesktop(0, false, 0x1FF); if (h == IntPtr.Zero || !SetThreadDesktop(h)) return;
        for (int i = 0; i < 12; i++) { int d = i % 2 == 0 ? 1 : -1; mouse_event(1, 40 * d, 25 * d, 0, UIntPtr.Zero); Thread.Sleep(60); } }); t.Start(); t.Join(); } }'
  }
  for ($n = 0; $n -lt 3 -and (Get-InputDesktop) -eq 'Screen-saver'; $n++) { [BionSaver]::Nudge(); Start-Sleep -Milliseconds 700 }
}
# one typist at a time: two sends at once would paste into each other's line
$turn = New-Object System.Threading.Mutex($false, 'Local\bion-live-notify')
try { if (-not $turn.WaitOne(60000)) { Say "LIVE-NOTIFY FAILED: another notify is still typing, Desktop was NOT told: $Text"; exit 1 } } catch [System.Threading.AbandonedMutexException] {}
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

# paste through the clipboard (reliable for long text), then restore what was there
function Send-Paste([string]$keys, [string]$what) {
  $old = $null; try { $old = [System.Windows.Forms.Clipboard]::GetText() } catch {}
  [System.Windows.Forms.Clipboard]::SetText($what)
  [System.Windows.Forms.SendKeys]::SendWait($keys)
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 400
  if ($old) { try { [System.Windows.Forms.Clipboard]::SetText($old) } catch {} }
}

$ended = ''
$saverEnded = $null # when this run ended a screensaver: its own mouse movement then resets the idle clock
# Nobody uses the PC: a minute without input, or a screensaver ran and nothing but our own nudge came since.
function Test-Away { $idle = [BionPage]::IdleSeconds(); return $idle -ge 60 -or ($saverEnded -and $idle -ge ((Get-Date) - $saverEnded).TotalSeconds - 0.5) }
$behind = [IntPtr]::Zero # the window that covered Claude when this run raised it: it goes back in front
function Restore-Front { if ($script:behind -eq [IntPtr]::Zero) { return }; $c = $script:behind; $script:behind = [IntPtr]::Zero
  $said = Restore-Cover ([IntPtr]$win.Current.NativeWindowHandle) $c; if ($said) { Say "live-notify: $said" } }
$putOut = $false # this run lit a dark display with nobody at the PC: it is put out again
for ($i = 1; $i -le $Attempts; $i++) {
  $desk = Get-InputDesktop
  $secure = $desk -eq 'Screen-saver' -and (Test-SaverSecure)
  if ($desk -eq 'Screen-saver' -and -not $secure) { Stop-Saver; $saverEnded = Get-Date; $desk = Get-InputDesktop; if ($desk -eq 'Default') { $ended = ', ended a screensaver first' } }
  if ($desk -ne 'Default') { $why = if ($desk -eq 'Screen-saver') { if ($secure) { 'a screensaver with sign-in runs' } else { 'the screensaver did not end' } } else { 'the screen is locked' }; Say "LIVE-NOTIFY HELD: $why ($desk), Desktop was NOT told: $Text"; exit 4 }
  try {
    $win = Find-ClaudeWindow
    if (-not $win) { throw 'Claude window not found' }
    # the pinned conversation, or none at all: a line in another chat is a line nobody at the Desk reads
    $wrong = Test-ChatPin $ChatFile $win.Current.Name
    if ($wrong) { Say "LIVE-NOTIFY WRONG CHAT: $wrong, Desktop was NOT told: $Text"; exit 5 }
    $box = Find-ByName $win 'Write your prompt to Claude' ([System.Windows.Automation.ControlType]::Edit)
    $away = Test-Away
    $cover = [BionPage]::Cover([IntPtr]$win.Current.NativeWindowHandle)
    if ($cover -ne [IntPtr]::Zero -and $away) { $behind = $cover } # also when the box can still be read: typing brings Claude to the front
    if (-not $box) {
      # the right chat, but the app hides its page from automation: nudge the window (page-wake.ps1)
      $page = [BionPage]::HasPage([IntPtr]$win.Current.NativeWindowHandle)
      $dark = [BionPage]::IsDark()
      if ($dark -and $away) { $putOut = $true }
      $off = if ($dark) { ', display was off' } else { '' }
      if ($cover -ne [IntPtr]::Zero) { $off += ", covered by $([BionPage]::Owner($cover))$(if (-not $away) { ', left alone because the PC is in use' })" }
      $woke = Invoke-PageWake { Find-ByName $win 'Write your prompt to Claude' ([System.Windows.Automation.ControlType]::Edit) } (Get-PageWakeSteps $win $dark $away $cover)
      foreach ($n in $woke.Notes) { Say "live-notify: $n" }
      $box = $woke.Box
      if (-not $box) { throw "prompt box not found (page window $(if ($page) { 'present' } else { 'missing' })$off, waking it did not help)" }
      $ended += ", brought the page back with $($woke.By)"
    }
    # never overwrite a draft Forces is typing: wait until the box is empty, or its text is abandoned (draft-rule.ps1)
    $vp = $null; try { $vp = $box.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) } catch {}
    $draft = ''; $since = $null; $carried = ''
    if ($vp -and $vp.Current.Value.Trim().Length -gt 0) {
      $draft = $vp.Current.Value
      $since = Get-AbandonedSince $DraftState $draft (Get-Date)
      if (-not $since) { throw 'prompt box has text in it (Forces typing?)' }
    } else { Clear-DraftSeen $DraftState }
    if (-not (Test-Away)) { $putOut = $false; $behind = [IntPtr]::Zero } # somebody came: their windows are theirs
    $box.SetFocus()
    Start-Sleep -Milliseconds 300
    # keys go to whatever window has the focus: without it, the line would be pasted into somebody's work
    $h = [IntPtr]$win.Current.NativeWindowHandle
    if ([BionPage]::Front() -ne $h -and -not [BionPage]::Focus($h)) { throw "Windows refused the focus, $([BionPage]::Owner([BionPage]::Front())) kept it; nothing typed" }
    if (-not $draft) { Send-Paste '^a' $Text }
    else {
      if ($vp.Current.Value -cne $draft) { throw 'prompt box has text in it (Forces typing?)' }
      if (-not (Test-DraftReady $draft $Text)) {
        # typed around the draft, never over it: nothing here selects or deletes
        Send-Paste '^{END}' "`n`n$Text"
        Send-Paste '^{HOME}' $DraftMarker
        $now = $vp.Current.Value
        if (-not (Test-DraftCarried $now $draft $Text)) {
          Set-DraftSeen $DraftState $now (Get-Date) # someone typed just then, or the app did something else: 30 quiet minutes again
          throw 'prompt box has text in it (an old draft could not be marked cleanly; nothing sent, nothing removed)'
        }
        Set-DraftSeen $DraftState $now $since # should Send fail, the next try only sends
      }
      $carried = ", with a draft of $($draft.Trim().Length) characters left since $($since.ToLocalTime().ToString('HH:mm'))"
    }
    if (Test-ChatPin $ChatFile $win.Current.Name) { throw 'the conversation was changed while the line was typed; nothing sent' }
    $send = Find-ByName $win 'Send message' ([System.Windows.Automation.ControlType]::Button)
    if (-not $send) { throw 'Send button not found (text not pasted?)' }
    $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    Start-Sleep -Milliseconds 800
    # proof: the Send button is gone or the box is empty once the message left
    $after = Find-ByName $win 'Send message' ([System.Windows.Automation.ControlType]::Button)
    if ($after -and $after.Current.IsEnabled) { throw 'Send button still active after click' }
    Clear-DraftSeen $DraftState
    Restore-Front
    if ($putOut) { [BionPage]::Dark() }
    Say "live-notify sent (attempt $i$ended$carried): $Text [into: $($win.Current.Name)]"
    exit 0
  } catch {
    Say "live-notify attempt $i/$Attempts failed$($ended): $($_.Exception.Message)"
    if ($i -lt $Attempts) { Start-Sleep -Milliseconds $DelayMs }
  }
}
Restore-Front
if ($putOut -and (Test-Away)) { [BionPage]::Dark() }
Say "LIVE-NOTIFY FAILED after $Attempts attempts: Desktop was NOT told: $Text"
exit 1
