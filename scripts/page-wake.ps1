# The page wake of live-notify.ps1 (Desk ruling 894c66db, 26 Dec 2026), apart so that it can be tested without a screen.
# After a start the Claude app can show its page to people but not to automation: its window then has no child 'Chrome_RenderWidgetHostHWND'
# and every try ends in 'prompt box not found' (26 Dec, 17:13 to 17:58, until Forces used the window). Asking again changes nothing, so
# the window is nudged: first a resize by one pixel and back, which takes no focus; then the focus, only when nobody uses the PC.
# The cause seen live (27 Dec 2026, mail e97148f2): the display was off. The app then takes its page for unseen and parks the page's window
# under a hidden one; no nudge helps, and a restarted app would hide its page again. So a dark display is lit first, by a request to
# Windows and not by a simulated key or mouse, and put out again after the line when nobody was at the PC.
# The second cause (29 Dec 2026, mail 52bb6a01): another window covers the whole Claude window, the display on. The app hides its page just the
# same, and Windows refuses the focus step. So a covered window is raised above its cover without taking the focus, only when nobody uses the PC,
# and the cover is put back in front after the line. Cover and refusals are logged by program name, never by window title.

if (-not ('BionPage' -as [type])) {
  Add-Type 'using System; using System.Text; using System.Runtime.InteropServices; public class BionPage {
    delegate bool CB(IntPtr h, IntPtr l); public struct RECT { public int L, T, R, B; } struct LII { public uint size, time; }
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h, int i);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int n);
    [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int l, int t, int r, int b);
    [DllImport("gdi32.dll")] static extern int CombineRgn(IntPtr d, IntPtr a, IntPtr b, int mode);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, CB cb, IntPtr l);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint f);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII l);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint f);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate uint PowerCB(IntPtr c, uint t, IntPtr s); struct SUB { public PowerCB cb; public IntPtr ctx; }
    [DllImport("powrprof.dll")] static extern uint PowerSettingRegisterNotification(ref Guid g, uint f, ref SUB s, out IntPtr h);
    [DllImport("powrprof.dll")] static extern uint PowerSettingUnregisterNotification(IntPtr h);
    // GUID_CONSOLE_DISPLAY_STATE: Windows answers a new subscriber at once with 0 off, 1 on, 2 dimmed. No answer counts as on.
    public static bool IsDark() { var id = new Guid("6FE69556-704A-47A0-8F24-C28D936FDA47"); int state = -1; IntPtr h; var s = new SUB();
      s.cb = (c, t, p) => { state = Marshal.ReadInt32(p, 20); return 0; };
      if (PowerSettingRegisterNotification(ref id, 2, ref s, out h) != 0) return false;
      for (int i = 0; i < 10 && state < 0; i++) System.Threading.Thread.Sleep(30);
      PowerSettingUnregisterNotification(h); GC.KeepAlive(s.cb); return state == 0; }
    public static void Light() { SetThreadExecutionState(2); } // ES_DISPLAY_REQUIRED, once
    public static void Dark() { PostMessageW(GetShellWindow(), 0x112, (IntPtr)0xF170, (IntPtr)2); } // SC_MONITORPOWER, off
    public static bool HasPage(IntPtr w) { bool found = false; EnumChildWindows(w, (h, l) => { var s = new StringBuilder(100); GetClassNameW(h, s, 100);
      if (s.ToString() == "Chrome_RenderWidgetHostHWND") found = true; return !found; }, IntPtr.Zero); return found; }
    public static double IdleSeconds() { var l = new LII(); l.size = 8; if (!GetLastInputInfo(ref l)) return 0; return unchecked((uint)Environment.TickCount - l.time) / 1000.0; }
    // one pixel shorter and back; no move, no change of order, no focus. A maximized or minimized window is left alone.
    public static void Resize(IntPtr w) { RECT r; if (IsZoomed(w) || IsIconic(w) || !GetWindowRect(w, out r)) return;
      const uint F = 0x2 | 0x4 | 0x10; int x = r.R - r.L, y = r.B - r.T;
      try { SetWindowPos(w, IntPtr.Zero, 0, 0, x, y - 1, F); System.Threading.Thread.Sleep(150); } finally { SetWindowPos(w, IntPtr.Zero, 0, 0, x, y, F); } }
    // The window that hides the last visible part of w, or zero when some of w can be seen. Windows above w are taken off its area one by one.
    public static IntPtr Cover(IntPtr w) { RECT r; if (!IsWindowVisible(w) || IsIconic(w) || !GetWindowRect(w, out r)) return IntPtr.Zero;
      int x = GetSystemMetrics(76), y = GetSystemMetrics(77); // the whole desktop, all screens
      IntPtr left = CreateRectRgn(Math.Max(r.L, x), Math.Max(r.T, y), Math.Min(r.R, x + GetSystemMetrics(78)), Math.Min(r.B, y + GetSystemMetrics(79)));
      try { int n = 0; for (IntPtr h = GetWindow(w, 3); h != IntPtr.Zero && n++ < 2000; h = GetWindow(h, 3)) { // GW_HWNDPREV: the next one up
          int cloaked = 0; if (!IsWindowVisible(h) || IsIconic(h)) continue; DwmGetWindowAttribute(h, 14, out cloaked, 4);
          if (cloaked != 0 || (GetWindowLongW(h, -20) & 0x80020) != 0 || !GetWindowRect(h, out r)) continue; // cloaked, layered or click-through hides nothing
          IntPtr top = CreateRectRgn(r.L, r.T, r.R, r.B); int kind = CombineRgn(left, left, top, 4); DeleteObject(top);
          if (kind == 1) return h; } // nothing of w left
        return IntPtr.Zero; } finally { DeleteObject(left); } }
    // above every ordinary window without the focus: a moment topmost, then ordinary again. False: something still covers it.
    public static bool Raise(IntPtr w) { const uint F = 0x1 | 0x2 | 0x10;
      try { SetWindowPos(w, (IntPtr)(-1), 0, 0, 0, 0, F); } finally { SetWindowPos(w, (IntPtr)(-2), 0, 0, 0, 0, F); } return Cover(w) == IntPtr.Zero; }
    public static void Lower(IntPtr w, IntPtr under) { SetWindowPos(w, under, 0, 0, 0, 0, 0x1 | 0x2 | 0x10); }
    public static IntPtr Front() { return GetForegroundWindow(); }
    public static string Owner(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); try { return System.Diagnostics.Process.GetProcessById((int)p).ProcessName; } catch { return "an unknown program"; } }
    // True when w really has the focus afterwards: the answer of SetForegroundWindow alone does not prove it.
    public static bool Focus(IntPtr w) { SetForegroundWindow(w); for (int i = 0; i < 10; i++) { if (GetForegroundWindow() == w) return true; System.Threading.Thread.Sleep(30); } return false; }
  }'
}

# The steps for a real window, in order. A step may return a remark for the log. $away: nobody uses the PC.
function Get-PageWakeSteps($win, [bool]$dark = [BionPage]::IsDark(), [bool]$away = ([BionPage]::IdleSeconds() -ge 60), [IntPtr]$cover = [BionPage]::Cover([IntPtr]$win.Current.NativeWindowHandle)) {
  $h = [IntPtr]$win.Current.NativeWindowHandle
  $steps = @()
  if ($dark) { $steps += @{ Name = 'the display, which was off'; Do = { [BionPage]::Light() } } }
  if ($cover -ne [IntPtr]::Zero -and $away) {
    $steps += @{ Name = "uncovering it (it was behind $([BionPage]::Owner($cover)))"; Do = { if (-not [BionPage]::Raise($h)) { 'raising the window did not uncover it' } }.GetNewClosure() }
  }
  $steps += @(@{ Name = 'a resize'; Do = { [BionPage]::Resize($h) }.GetNewClosure() })
  if ($away) { $steps += @{ Name = 'the focus'; Do = { if (-not [BionPage]::Focus($h)) { "Windows refused the focus, $([BionPage]::Owner([BionPage]::Front())) kept it" } }.GetNewClosure() } }
  return ,$steps
}

# Runs the steps until $find returns the prompt box. Returns @{ Box; By; Notes }: By names the step after which the box was there, and the
# steps before it, which may have done the work (29 Dec 2026: 'a resize' got the credit right after the uncovering). Box is $null when none helped.
function Invoke-PageWake([scriptblock]$find, $steps, [int]$tries = 6, [int]$waitMs = 500) {
  $notes = @(); $before = @()
  foreach ($s in $steps) {
    try { $notes += @(& $s.Do | Where-Object { $_ -is [string] }) } catch { $notes += "$($s.Name) failed: $($_.Exception.Message)"; continue }
    for ($n = 0; $n -lt $tries; $n++) {
      Start-Sleep -Milliseconds $waitMs
      $box = & $find
      if ($box) { return @{ Box = $box; By = $s.Name + $(if ($before) { ", after $($before -join ' and ')" }); Notes = $notes } }
    }
    $before += $s.Name
  }
  return @{ Box = $null; By = ''; Notes = $notes }
}

# The window that covered Claude goes back in front, with the focus if Claude took it. Returns a remark when Windows refused.
function Restore-Cover([IntPtr]$claude, [IntPtr]$cover) {
  if ([BionPage]::Front() -ne $claude) { [BionPage]::Lower($claude, $cover); return '' }
  if ([BionPage]::Focus($cover)) { return '' }
  return "Windows refused to give the focus back to $([BionPage]::Owner($cover)), Claude stays in front"
}
