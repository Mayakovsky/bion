// Claude Code passes each hook a JSON object on stdin (session_id, cwd, tool_name, stop_hook_active,
// ...). Read it when stdin is a pipe; give up after `ms` so a manual run (stdin a TTY or never closed)
// never hangs a hook.

export async function readHookInput(ms = 500): Promise<Record<string, unknown>> {
  if (process.stdin.isTTY) return {}
  return new Promise((resolve) => {
    let buf = ''
    const done = (): void => {
      clearTimeout(t)
      process.stdin.removeAllListeners()
      process.stdin.pause()
      try {
        resolve(buf.trim() ? (JSON.parse(buf) as Record<string, unknown>) : {})
      } catch {
        resolve({})
      }
    }
    const t = setTimeout(done, ms)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (d) => (buf += d))
    process.stdin.on('end', done)
    process.stdin.on('error', done)
  })
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

/** Hooks act only for an interactive (primary) Claude Code session: a `claude -p` sub-session runs
 *  one bounded task and must neither be recorded as the agent nor be held by its Stop gate (Bion
 *  CLAUDE.md, sub-session policy). Claude Code sets CLAUDE_CODE_ENTRYPOINT=cli for interactive runs;
 *  unset means a manual run from a shell, which also counts. */
export function isPrimarySession(env: NodeJS.ProcessEnv = process.env): boolean {
  const e = env.CLAUDE_CODE_ENTRYPOINT
  return !e || e === 'cli'
}

/** The `bion mail wait` tool call itself must not flip the state back to working (it sets
 *  waiting-mail on entry, and an async PreToolUse hook would race it). */
export function isMailWaitCall(hook: Record<string, unknown>): boolean {
  const input = hook.tool_input as { command?: unknown } | undefined
  return typeof input?.command === 'string' && /\bmail(\.ts)?\s+wait\b/.test(input.command)
}
