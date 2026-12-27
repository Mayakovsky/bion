# The page wake of live-notify.ps1 (Desk ruling 894c66db, 26 Dec 2026), apart so that it can be tested without a screen.
# After a start the Claude app can show its page to people but not to automation: its window then has no child 'Chrome_RenderWidgetHostHWND'
# and every try ends in 'prompt box not found' (26 Dec, 17:13 to 17:58, until Forces used the window). Asking again changes nothing, so
# the window is nudged: first a resize by one pixel and back, which takes no focus; then the focus, only when nobody uses the PC.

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
function Get-PageWakeSteps($win) {
  $h = [IntPtr]$win.Current.NativeWindowHandle
  $steps = @(@{ Name = 'a resize'; Do = { [BionPage]::Resize($h) }.GetNewClosure() })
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
