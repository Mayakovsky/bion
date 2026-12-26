# The conversation pin of live-notify.ps1 (Desk directive R25, 26 Dec 2026), apart so that it can be tested without a screen.
# A line typed into another conversation counted as delivered, and nobody read it. The file holds one line: the title of the Desk's chat.

# $null when the open window shows the pinned conversation, else what is wrong. The app writes "<title> - Claude", with a hyphen or a dash.
function Test-ChatPin([string]$file, [string]$window) {
  $want = ''
  if ($file) { try { $want = [System.IO.File]::ReadAllText($file, [System.Text.Encoding]::UTF8).Trim() } catch {} }
  if (-not $want) { return "no conversation is configured (.bion/state/chat-title.txt)" }
  if (($window -replace '\s+[-\u2013\u2014]\s+Claude$', '').Trim() -ceq $want) { return $null }
  return "expected the conversation <<$want>>"
}
