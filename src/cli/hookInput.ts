import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '../core/agentState.js'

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

/** File mapping a Claude Code session id to the agent it runs as: `{ "<session_id>": "kov2" }`. */
export const SESSION_AGENTS_FILE = 'session-agents.json'

/** The agent a hook acts for. The global hooks name `kov`, but a second implementer instance (`kov2`)
 *  runs under the same ~/.claude/settings.json; without this its heartbeats and Stop gate would
 *  impersonate `kov`. Order: `BION_AGENT` env var, then the session's entry in
 *  `<state dir>/session-agents.json`, then the agent named on the command line. */
export function resolveAgent(
  argAgent: string,
  hook: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  root?: string,
): string {
  const fromEnv = env.BION_AGENT?.trim()
  if (fromEnv) return fromEnv
  const sid = str(hook.session_id)
  if (sid) {
    try {
      const map = JSON.parse(readFileSync(join(stateDir(root), SESSION_AGENTS_FILE), 'utf8')) as Record<string, unknown>
      const mapped = str(map[sid])
      if (mapped) return mapped
    } catch {
      /* no map, or unreadable: fall through */
    }
  }
  return argAgent
}
