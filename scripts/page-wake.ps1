# The page wake of live-notify.ps1 (Desk ruling 894c66db, 26 Dec 2026), apart so that it can be tested without a screen.
# After a start the Claude app can show its page to people but not to automation: its window then has no child 'Chrome_RenderWidgetHostHWND'
# and every try ends in 'prompt box not found' (26 Dec, 17:13 to 17:58, until Forces used the window). Asking again changes nothing, so
# the window is nudged: first a resize by one pixel and back, which takes no focus; then the focus, only when nobody uses the PC.
# The cause seen live (27 Dec 2026, mail e97148f2): the display was off. The app then takes its page for unseen and parks the page's window
# under a hidden one; no nudge helps, and a restarted app would hide its page again. So a dark display is lit first, by a request to
# Windows and not by a simulated key or mouse, and put out again after the line when nobody was at the PC.

if (-not ('BionPage' -as [type])) {
  Add-Type 'using System; using System.Text; using System.Runtime.InteropServices; public class BionPage {
    delegate bool CB(IntPtr h, IntPtr l); public struct RECT { public int L, T, R, B; } struct LII { public uint size, time; }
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
    public static void Focus(IntPtr w) { SetForegroundWindow(w); }
  }'
}

# The steps for a real window, in order.
function Get-PageWakeSteps($win, [bool]$dark = [BionPage]::IsDark()) {
  $h = [IntPtr]$win.Current.NativeWindowHandle
  $steps = @()
  if ($dark) { $steps += @{ Name = 'the display, which was off'; Do = { [BionPage]::Light() } } }
  $steps += @(@{ Name = 'a resize'; Do = { [BionPage]::Resize($h) }.GetNewClosure() })
  if ([BionPage]::IdleSeconds() -ge 60) { $steps += @{ Name = 'the focus'; Do = { [BionPage]::Focus($h) }.GetNewClosure() } }
  return ,$steps
}

# Runs the steps until $find returns the prompt box. Returns @{ Box; By }: By names the step that helped; Box is $null when none did.
function Invoke-PageWake([scriptblock]$find, $steps, [int]$tries = 6, [int]$waitMs = 500) {
  foreach ($s in $steps) {
    try { & $s.Do | Out-Null } catch { continue }
    for ($n = 0; $n -lt $tries; $n++) {
      Start-Sleep -Milliseconds $waitMs
      $box = & $find
      if ($box) { return @{ Box = $box; By = $s.Name } }
    }
  }
  return @{ Box = $null; By = '' }
}
