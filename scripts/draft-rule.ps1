# The abandoned-draft rule of live-notify.ps1 (Desk directive 5447bbc7, 26 Dec 2026), apart so that it can be tested without a screen.
# Text in the chat box that stays the same for 30 minutes while lines wait is abandoned: the lines are typed after it and it goes out with
# them, marked, at the head of the message. The draft itself is never cleared, retyped or copied to disk: the state file has its hash only.
$DraftMinutes = 30
$DraftMarker = '[Bion, not sent by Forces] your unsent draft: '

function Get-DraftHash([string]$value) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  return [System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($value))).Replace('-', '')
}
function Set-DraftSeen([string]$state, [string]$value, [datetime]$since) {
  [System.IO.File]::WriteAllText($state, (@{ sha = (Get-DraftHash $value); since = $since.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress))
}
function Clear-DraftSeen([string]$state) { if ($state) { Remove-Item -LiteralPath $state -Force -ErrorAction SilentlyContinue } }

# Since when the box has held exactly this text, or $null when that is under 30 minutes. A text not seen last time starts the clock;
# so does a state file that is missing, broken or from the future.
function Get-AbandonedSince([string]$state, [string]$value, [datetime]$now) {
  if (-not $state) { return $null }
  $now = $now.ToUniversalTime()
  try {
    $seen = [System.IO.File]::ReadAllText($state) | ConvertFrom-Json
    $since = [datetime]::Parse($seen.since, [cultureinfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    if ($seen.sha -eq (Get-DraftHash $value) -and $since -le $now) { if (($now - $since).TotalMinutes -ge $DraftMinutes) { return $since } else { return $null } }
  } catch {}
  Set-DraftSeen $state $value $now
  return $null
}

# Is the box now: marker, the whole draft, the line? Spacing aside: the app shows line breaks its own way.
function Test-DraftCarried([string]$value, [string]$draft, [string]$text) {
  $v, $m, $d, $t = $value, $DraftMarker, $draft, $text | ForEach-Object { $_ -replace '[\s\u200B\uFEFF]', '' }
  return $v.Equals($m + $d + $t, [System.StringComparison]::Ordinal)
}
# Left by an earlier try whose Send failed: marked already, and ending with this very line.
function Test-DraftReady([string]$value, [string]$text) {
  $v, $m, $t = $value, $DraftMarker, $text | ForEach-Object { $_ -replace '[\s\u200B\uFEFF]', '' }
  return $v.StartsWith($m, [System.StringComparison]::Ordinal) -and $v.EndsWith($t, [System.StringComparison]::Ordinal)
}
