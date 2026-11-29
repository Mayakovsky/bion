#!/usr/bin/env node
// PreToolUse guard for Write|Edit|MultiEdit (coordination overhaul §3D / §7.3): a packet written by
// hand into a Bion mailbox has no `messages` row, so Bion can't route, dedupe, count or consume it
// (the 26 Nov failure). Refuse it with exit code 2 (Claude Code shows stderr to the agent) and point
// at `bion mail send`. Plain Node, no dependencies, so it adds almost nothing to each edit.
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (buf += d))
process.stdin.on('end', () => {
  let input = {}
  try {
    input = JSON.parse(buf || '{}')
  } catch {
    process.exit(0) // unreadable input: never block on our own parsing problem
  }
  const p = String(input?.tool_input?.file_path ?? input?.tool_input?.path ?? '').replace(/\\/g, '/').toLowerCase()
  if (/(^|\/)\.bion\/mail\//.test(p)) {
    process.stderr.write(
      'Refused: never write into .bion\\mail by hand. Use `bion mail send --from kov --to desktop --intent <op> ' +
        '--project <p> [--refs ...] [--field k=v] [--note "..."]` so the packet gets its messages row.\n',
    )
    process.exit(2)
  }
  process.exit(0)
})
