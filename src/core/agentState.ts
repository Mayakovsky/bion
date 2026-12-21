import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { repoPath } from '../paths.js'
import { listBox } from '../mailbox/mailbox.js'
import type { Executor } from '../db/pool.js'
import { callerFromEnv, heldByOther, readSession, patchSession } from './lane.js'

// Agent heartbeat (coordination overhaul §3A / §7.1). Claude Code hooks call `bion state <agent> <state>`
// at fixed points; this writes .bion/state/<agent>.json (write-then-rename, so a reader never sees a
// half-written file) and, when something worth recording changed, one `events` row kind='agent.state'.
//
// Must never block or fail a Claude Code hook: the file write is synchronous and local; the DB insert
// is best-effort with a hard timeout, and a DB failure is logged once (until the next success) to
// .bion/state/<agent>.log, never thrown.

export const AGENT_STATES = ['working', 'idle', 'waiting', 'waiting-mail', 'up', 'down'] as const
export type AgentStateName = (typeof AGENT_STATES)[number]

export function isAgentState(s: string): s is AgentStateName {
  return (AGENT_STATES as readonly string[]).includes(s)
}

export interface CurrentTask {
  id: string
  status: string
  message_ref: string | null
  since: string
}

export interface AgentStateFile {
  agent: string
  state: AgentStateName
  /** When `state` last changed. */
  since: string
  /** Last time any hook wrote the file. */
  ts: string
  session_id: string | null
  cwd: string | null
  last_tool: string | null
  why: string | null
  current_task: CurrentTask | null
  unread_count: number
  /** Start of the current turn (UserPromptSubmit); the gate looks for an outbound packet after it. */
  turn_started: string | null
  /** Loop guard for the Stop gate: the last reason it returned and how many times in a row. */
  gate_last_reason: string | null
  gate_hits: number
  /** Set while a DB failure has been logged, so it is logged once, not on every hook. */
  db_error_logged: boolean
  /** Comms hardening H5: the cwd the session started in (SessionStart), where `claude --resume` finds it. */
  session_cwd?: string | null
  /** Comms hardening H1: when the last `bion mail wait` returned (the gate's idle loop needs one between stops). */
  last_wait_at?: string | null
}

export function stateDir(root?: string): string {
  return root ?? process.env.BION_STATE_DIR ?? repoPath('.bion', 'state')
}

export function statePath(agent: string, root?: string): string {
  return join(stateDir(root), `${agent}.json`)
}

// ── Comms hardening: the sleep flag ───────────────────────────────────────────────────────────────
// `.bion/state/<agent>.sleep` exists only after a `sleep` packet from a Desktop identity; any other packet to the agent removes it.
// While it is set the Stop gate lets the agent stop (state down) and the daemon never wakes it.

export function sleepFlagPath(agent: string, root?: string): string {
  return join(stateDir(root), `${agent}.sleep`)
}

export function isAsleep(agent: string, root?: string): boolean {
  return existsSync(sleepFlagPath(agent, root))
}

export function setSleepFlag(agent: string, why: string, root?: string): void {
  const p = sleepFlagPath(agent, root)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, `${new Date().toISOString()} ${why}
`, 'utf8')
}

export function clearSleepFlag(agent: string, root?: string): boolean {
  const p = sleepFlagPath(agent, root)
  if (!existsSync(p)) return false
  rmSync(p, { force: true })
  return true
}

export function readState(agent: string, root?: string): AgentStateFile | null {
  const p = statePath(agent, root)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as AgentStateFile
  } catch {
    return null // a corrupt file is treated as absent; the next write replaces it
  }
}

export function writeStateFile(s: AgentStateFile, root?: string): string {
  const p = statePath(s.agent, root)
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', 'utf8')
  try {
    renameRetry(tmp, p)
  } catch (err) {
    rmSync(tmp, { force: true }) // never leave the temp file behind (FX Lab R2: 18 kov.json.*.tmp had piled up)
    throw err
  }
  return p
}

/** On Windows a rename onto a file that another process is renaming or has open fails with EPERM/EBUSY/EACCES. Claude Code
 *  fires several hooks at once (parallel tool calls), each one a `bion state` process writing the same <agent>.json, so this
 *  happens in normal use. Retry briefly, as graceful-fs does; the last writer wins, which is what the state file wants. */
function renameRetry(from: string, to: string, tries = 40): void {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (i >= tries || !(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 20))
    }
  }
}

export function blankState(agent: string, now: string): AgentStateFile {
  return {
    agent,
    state: 'up',
    since: now,
    ts: now,
    session_id: null,
    cwd: null,
    last_tool: null,
    why: null,
    current_task: null,
    unread_count: 0,
    turn_started: null,
    gate_last_reason: null,
    gate_hits: 0,
    db_error_logged: false,
  }
}

/** Unread packets on disk for `agent`, across the flat and per-project boxes. */
export function unreadCount(agent: string, mailRoot?: string): number {
  try {
    return listBox(agent, 'unread', mailRoot).length
  } catch {
    return 0
  }
}

export interface SetStateOptions {
  tool?: string
  why?: string
  session?: string
  cwd?: string
  /** UserPromptSubmit: mark the start of a new turn (resets the gate's loop guard). */
  turn?: boolean
  now?: Date
  stateRoot?: string
  mailRoot?: string
  /** DB executor; omit to skip the DB entirely (file only). */
  exec?: Executor
  /** Hard cap on the DB step. Default 2000 ms. */
  dbTimeoutMs?: number
}

export interface SetStateResult {
  state: AgentStateFile
  changed: boolean
  /** true when an agent.state event was inserted. */
  evented: boolean
  /** Set when the DB step failed or timed out (the file was still written). */
  dbError?: string
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
    t.unref?.()
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

/**
 * Record an agent's state. Always writes the file. Inserts an `agent.state` event only when the
 * state, the session or the current task changed (a PreToolUse/PostToolUse pair fires on every
 * tool call; recording each would flood `events` with rows that say nothing new). On the first
 * `working` after a task was claimed, moves that task to `in_progress`.
 */
export async function setState(agent: string, state: AgentStateName, opts: SetStateOptions = {}): Promise<SetStateResult> {
  const nowIso = (opts.now ?? new Date()).toISOString()
  // another session of the agent holds its lane: this one's state is its own business, and the agent's file stays the holder's
  const other = opts.session ? heldByOther(agent, opts.session, opts.stateRoot, (opts.now ?? new Date()).getTime()) : null
  const prev = other ? readSession(agent, opts.session!, opts.stateRoot) : readState(agent, opts.stateRoot)
  const base = prev ?? blankState(agent, nowIso)
  const sessionChanged = !!opts.session && opts.session !== base.session_id
  const stateChanged = !prev || prev.state !== state

  const next: AgentStateFile = {
    ...base,
    state,
    since: stateChanged ? nowIso : base.since,
    ts: nowIso,
    session_id: opts.session ?? base.session_id,
    cwd: opts.cwd ?? base.cwd,
    last_tool: opts.tool ?? (state === 'working' ? base.last_tool : null),
    why: opts.why ?? null,
    unread_count: unreadCount(agent, opts.mailRoot),
  }
  if (opts.turn) {
    next.turn_started = nowIso
    next.gate_last_reason = null
    next.gate_hits = 0
  }

  let taskChanged = false
  let evented = false
  let dbError: string | undefined

  if (opts.exec && !other) {
    const exec = opts.exec
    try {
      await withTimeout(
        (async () => {
          // claimed -> in_progress on the first working state after the claim
          if (state === 'working' && next.current_task?.status === 'claimed') {
            await exec.query(
              `UPDATE tasks SET status = 'in_progress', updated = now() WHERE id = $1 AND status = 'claimed'`,
              [next.current_task.id],
            )
            next.current_task = { ...next.current_task, status: 'in_progress', since: nowIso }
            taskChanged = true
          }
          if (stateChanged || sessionChanged || taskChanged) {
            await exec.query(
              `INSERT INTO events (kind, payload, source, dedup_key) VALUES ('agent.state', $1, $2, $3)
               ON CONFLICT (dedup_key) DO NOTHING`,
              [
                {
                  agent,
                  state,
                  since: next.since,
                  session_id: next.session_id,
                  cwd: next.cwd,
                  last_tool: next.last_tool,
                  why: next.why,
                  current_task: next.current_task?.id ?? null,
                  unread_count: next.unread_count,
                },
                `bion-state:${agent}`,
                `agent.state:${agent}:${nowIso}:${randomUUID()}`,
              ],
            )
            evented = true
          }
        })(),
        opts.dbTimeoutMs ?? 2000,
      )
      next.db_error_logged = false
    } catch (err) {
      dbError = (err as Error).message
      if (!base.db_error_logged) {
        logOnce(agent, `DB step failed (file written anyway): ${dbError}`, opts.stateRoot)
        next.db_error_logged = true
      }
    }
  }

  if (opts.session) patchSession(agent, opts.session, { ...next, ...sessionFacts(opts.session) }, opts.stateRoot)
  if (!other) writeStateFile(next, opts.stateRoot)
  return { state: next, changed: stateChanged, evented, dbError }
}

/** What the session's own hook knows of it: a window or a round, and its process. */
function sessionFacts(session: string): { kind?: 'window' | 'round'; pid?: number | null } {
  const me = callerFromEnv(process.env, session)
  return me ? { kind: me.kind, pid: me.pid } : {}
}

function logOnce(agent: string, line: string, root?: string): void {
  try {
    const p = join(stateDir(root), `${agent}.log`)
    mkdirSync(dirname(p), { recursive: true })
    appendFileSync(p, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* never let logging break a hook */
  }
}

/** Patch fields of the state file without changing the state (used by poll/send/gate). */
export function patchState(agent: string, patch: Partial<AgentStateFile>, root?: string): AgentStateFile {
  const nowIso = new Date().toISOString()
  const base = readState(agent, root) ?? blankState(agent, nowIso)
  const next = { ...base, ...patch, agent }
  writeStateFile(next, root)
  return next
}
