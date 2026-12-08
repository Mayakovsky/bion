import { existsSync, readdirSync, watch, type FSWatcher } from 'node:fs'
import { basename, join } from 'node:path'
import type { Executor } from '../db/pool.js'
import { listBox, mailboxRoot } from '../mailbox/mailbox.js'
import { isAsleep, patchState, readState, setState, type AgentStateFile } from './agentState.js'

// Stop gate (coordination overhaul §3B / §7.2) and the cheap wait (§3C1).
//
// `bion gate <agent>` is the agent's Claude Code `Stop` hook. Claude Code keeps the agent working when
// a Stop hook prints {"decision":"block","reason":...}; the directive's {"continue":true,...} shape is
// emitted alongside it (continue:true is Claude Code's default and harmless), so both readings hold.

export const REASON_UNREAD = 'unread mail: poll and act'
export const REASON_REPORT = 'send status packet (done/blocked/next)'
/** Comms hardening H1: with nothing pending the agent does not stop, it waits for mail (the idle loop costs nothing while blocked). */
export const REASON_WAIT_PREFIX = 'run: bion mail wait'
export function reasonWait(agent: string): string {
  return `${REASON_WAIT_PREFIX} ${agent} --max 540, then poll`
}
/** Stops in a row on the wait reason with no `bion mail wait` between them before the gate lets the agent stop (a spin guard). */
export const WAIT_SPIN_LIMIT = 3

export interface StopHookInput {
  session_id?: string
  cwd?: string
  stop_hook_active?: boolean
}

export interface GateDecision {
  /** null = allow the stop. */
  reason: string | null
  /** What to print on stdout for Claude Code. */
  output: Record<string, unknown>
  /** Why the gate allowed a stop it would otherwise have blocked (loop guard / DB down). */
  note?: string
}

export interface GateDeps {
  stateRoot?: string
  mailRoot?: string
  /** DB executor; when absent or failing, the gate decides from the mailbox files alone. */
  exec?: Executor
  now?: Date
  /** Comms hardening H2: send the agent's status packet itself (no model in the loop). Resolves true when one was sent. */
  autoReport?: () => Promise<boolean>
}

/** True when `agent` has sent no packet since the turn began (the hook sends one for it, H2). */
async function sentNoPacket(agent: string, state: AgentStateFile | null, exec: Executor): Promise<boolean> {
  if (!state?.turn_started) return false // no turn recorded: nothing to report on
  const sent = await exec.query<{ id: string }>(`SELECT id FROM messages WHERE sender = $1 AND ts >= $2 LIMIT 1`, [agent, state.turn_started])
  return sent.rows.length === 0
}

/** True when `agent` holds an open task and has sent no packet since the turn began. */
async function owesReport(agent: string, state: AgentStateFile | null, exec: Executor): Promise<boolean> {
  const open = await exec.query<{ id: string }>(
    `SELECT id FROM tasks WHERE owner = $1 AND status IN ('claimed','in_progress') LIMIT 1`,
    [agent],
  )
  if (!open.rows.length) return false
  const since = state?.turn_started ?? state?.since ?? new Date(0).toISOString()
  const sent = await exec.query<{ id: string }>(`SELECT id FROM messages WHERE sender = $1 AND ts >= $2 LIMIT 1`, [
    agent,
    since,
  ])
  return sent.rows.length === 0
}

export async function gate(agent: string, input: StopHookInput, deps: GateDeps = {}): Promise<GateDecision> {
  const state = readState(agent, deps.stateRoot)
  let reason: string | null = null
  let note: string | undefined

  if (listBox(agent, 'unread', deps.mailRoot).length > 0) {
    reason = REASON_UNREAD
  } else if (isAsleep(agent, deps.stateRoot)) {
    // a `sleep` packet from Desktop: the one case where the agent may stop
    await setState(agent, 'down', { session: input.session_id, cwd: input.cwd, why: 'gate: sleep flag', stateRoot: deps.stateRoot, mailRoot: deps.mailRoot, exec: deps.exec, now: deps.now })
    patchState(agent, { gate_last_reason: null, gate_hits: 0 }, deps.stateRoot)
    return { reason: null, output: {}, note: 'sleep flag set' }
  } else if (deps.exec) {
    try {
      // H2: the hook sends the packet itself when the turn ended without one; only if that fails does an open task make the agent write it
      if (deps.autoReport && (await sentNoPacket(agent, state, deps.exec))) {
        try {
          if (await deps.autoReport()) note = 'auto status packet sent'
        } catch (err) {
          note = `auto status packet failed: ${(err as Error).message}`
        }
      }
      if (await owesReport(agent, state, deps.exec)) reason = REASON_REPORT
    } catch (err) {
      note = `task check skipped (DB): ${(err as Error).message}`
    }
  }

  // Loop guard: the same reason twice in a row while Claude Code is already continuing from a Stop
  // hook means the agent could not clear it; fall through to the wait rather than spin on it.
  if (reason && input.stop_hook_active && state?.gate_last_reason === reason && (state?.gate_hits ?? 0) >= 1) {
    note = `loop guard: "${reason}" twice in a row`
    reason = null
  }

  // H1: nothing (more) to clear: wait for mail instead of stopping. A `bion mail wait` resets gate_hits, so the hits only
  // add up when the agent keeps stopping without waiting; after WAIT_SPIN_LIMIT of those it may stop (the daemon backstop covers it).
  if (!reason) {
    const wait = reasonWait(agent)
    const hits = state?.gate_last_reason === wait ? state.gate_hits : 0
    if (hits < WAIT_SPIN_LIMIT) reason = wait
    else note = `spin guard: ${hits} stops without a mail wait`
  }

  if (reason) {
    patchState(agent, { gate_last_reason: reason, gate_hits: (state?.gate_last_reason === reason ? state.gate_hits : 0) + 1 }, deps.stateRoot)
    return { reason, output: { continue: true, decision: 'block', reason }, note }
  }

  await setState(agent, 'idle', {
    session: input.session_id,
    cwd: input.cwd,
    why: note ?? 'gate: nothing pending',
    stateRoot: deps.stateRoot,
    mailRoot: deps.mailRoot,
    exec: deps.exec,
    now: deps.now,
  })
  patchState(agent, { gate_last_reason: null, gate_hits: 0 }, deps.stateRoot)
  return { reason: null, output: {}, note }
}

// ── bion mail wait ───────────────────────────────────────────────────────────────────────────────

/** Every unread directory for `agent` (flat box + one per project) that exists now. */
function unreadDirs(agent: string, mailRoot?: string): string[] {
  const recipientDir = join(mailboxRoot(mailRoot ?? ''), agent)
  const dirs = [join(recipientDir, 'unread')]
  if (existsSync(recipientDir)) {
    for (const name of readdirSync(recipientDir)) {
      if (['unread', 'read', 'flagged', '.tmp'].includes(name)) continue
      dirs.push(join(recipientDir, name, 'unread'))
    }
  }
  return dirs.filter((d) => existsSync(d))
}

export interface WaitResult {
  /** Packet ids (file names without .md) unread when the wait returned; empty on timeout. */
  ids: string[]
  timedOut: boolean
  waitedMs: number
}

/**
 * Block until `agent` has an unread packet or `maxSecs` pass. Returns at once when one is already
 * waiting. Uses fs.watch on every unread dir, with a 1 s poll as the fallback (fs.watch can miss
 * events on some Windows volumes, and a project dir created mid-wait has no watcher yet).
 * Writes state `waiting-mail` on entry and `working` on exit.
 */
export async function waitForMail(
  agent: string,
  maxSecs: number,
  deps: { stateRoot?: string; mailRoot?: string; exec?: Executor; pollMs?: number } = {},
): Promise<WaitResult> {
  const t0 = Date.now()
  const pending = (): string[] => listBox(agent, 'unread', deps.mailRoot).map((p) => basename(p, '.md'))

  let ids = pending()
  if (ids.length) {
    await setState(agent, 'working', { why: `mail waiting: ${ids.join(',')}`, turn: true, ...deps })
    patchState(agent, { last_wait_at: new Date().toISOString(), gate_hits: 0 }, deps.stateRoot)
    return { ids, timedOut: false, waitedMs: 0 }
  }

  await setState(agent, 'waiting-mail', { why: `mail wait --max ${maxSecs}`, ...deps })
  const watchers: FSWatcher[] = []
  try {
    ids = await new Promise<string[]>((resolve) => {
      let done = false
      const finish = (v: string[]): void => {
        if (done) return
        done = true
        clearInterval(poll)
        clearTimeout(limit)
        resolve(v)
      }
      const check = (): void => {
        const now = pending()
        if (now.length) finish(now)
      }
      for (const d of unreadDirs(agent, deps.mailRoot)) {
        try {
          watchers.push(watch(d, () => check()))
        } catch {
          /* poll covers it */
        }
      }
      const poll = setInterval(check, deps.pollMs ?? 1000)
      const limit = setTimeout(() => finish([]), maxSecs * 1000)
    })
  } finally {
    for (const w of watchers) w.close()
  }
  // mail that arrived starts a new stretch of work, which owes its own status packet (turn: true); either way the gate's spin count resets
  await setState(agent, 'working', { why: ids.length ? `mail arrived: ${ids.join(',')}` : 'mail wait timed out', turn: ids.length > 0, ...deps })
  patchState(agent, { last_wait_at: new Date().toISOString(), gate_hits: 0 }, deps.stateRoot)
  return { ids, timedOut: ids.length === 0, waitedMs: Date.now() - t0 }
}
