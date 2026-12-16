import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAsleep, readState, unreadCount, type AgentStateFile } from '../core/agentState.js'
import { recordEvent } from '../core/events.js'
import { deskFor } from '../core/hookPackets.js'
import type { Executor } from '../db/pool.js'

// Comms hardening H5 (C2, BION-COMMS-HARDENING-KOV-directive.md): the daemon's backstop for a silent implementer. Each tick, an agent
// that has been idle, down, waiting or waiting-mail for over 10 minutes while it has unread mail (or, unless it is inside a mail wait,
// an open task) is woken: `claude --resume <its session> -p "bion: poll mail and act. You are <agent> ..." --permission-mode default --allowedTools <bion, Read, Edit, Write>` (a fresh session when none is known) in the folder its session started in. One
// `agent.wake` event and a status packet to its Desktop per wake. At most 3 wakes per agent per hour (then one `blocked` packet
// "wake cap hit"), never while it is working, never while a wake it started is still running, never with the sleep flag set.
// The woken session runs in the normal permission mode with WAKE_ALLOWED_TOOLS only (Desk, 8 Dec 2026).

export const WAKE_PROMPT = 'bion: poll mail and act'
/** The wake prompt names the agent and its poll command, so a session that starts without context still knows who it is. */
export function wakePrompt(agent: string): string {
  return (
    `${WAKE_PROMPT}. You are ${agent}, woken by the daemon with only the bion CLI and file reads/edits. First run \`bion mail peek --as ${agent}\` (reads without consuming). ` +
    `If any packet needs the screen, ssh, a browser, or anything beyond the bion CLI and file edits, do NOT poll: stop at once and leave the mail unread for the interactive session (the daemon raises a FAULT line). ` +
    `Otherwise run \`bion mail poll --as ${agent}\`, act on each packet, and report to Desktop with \`bion mail send --from ${agent}\`.`
  )
}
/** What a woken session may do without a person: the bion CLI (from either shell), and read and edit (incl. write) files in the folder it runs in. */
export const WAKE_ALLOWED_TOOLS = ['Bash(bion:*)', 'PowerShell(bion:*)', 'Read', 'Edit(./**)'] // Edit rules cover every file-writing tool (a Write(...) rule is ignored)

export interface WakeOptions {
  agents?: string[]
  /** How long the agent must have been quiet. Default 10 minutes. */
  quietMs?: number
  /** Wakes per agent per rolling hour. Default 3. */
  capPerHour?: number
  stateRoot?: string
  mailRoot?: string
  exec?: Executor
  /** Starts the wake; tests replace it. Default: the claude CLI (see wakeCommand). */
  spawnWake?: (agent: string, st: AgentStateFile) => ChildProcess | { pid?: number; exitCode: number | null }
  /** Sends a packet as `agent` to its Desktop; tests replace it. Default: the mail CLI's sendMail. */
  sendPacket?: (agent: string, intent: string, note: string, fields: Record<string, string>) => Promise<void>
  /** Kill a wake that runs longer than this. Default 45 minutes. */
  maxRunMs?: number
  /** FAULT threshold (rule C): idle this long with work pending. Default 5 minutes. */
  faultMs?: number
  /** Sends the FAULT live-notify line; tests replace it. Default: scripts/live-notify.ps1 in the background. */
  notify?: (line: string) => Promise<void>
}

export interface WakeState {
  history: Record<string, number[]>
  capNotifiedAt: Record<string, number>
  running: Record<string, { pid?: number; exitCode: number | null } | ChildProcess>
  /** rule C: the fault each agent was last notified for ('' = none open); a fault notifies once, again only after it clears */
  fault: Record<string, string>
}

export function createWakeState(): WakeState {
  return { history: {}, capNotifiedAt: {}, running: {}, fault: {} }
}

export interface WakeDecision {
  agent: string
  action: 'skip' | 'woke' | 'cap' | 'fault'
  why: string
}

/** The command a wake runs: resume the agent's own session when it is known, otherwise a fresh session. */
export function wakeCommand(st: AgentStateFile, env: NodeJS.ProcessEnv = process.env, agent = st.agent ?? 'kov'): { cmd: string; args: string[]; cwd: string | undefined } {
  // Desk decision (8 Dec 2026): normal permission mode plus an allowlist, never bypass. In a -p session anything not allowed is refused, not asked.
  const mode = env.BION_WAKE_PERMISSION_MODE?.trim() || 'default'
  const allowed = env.BION_WAKE_ALLOWED_TOOLS?.trim() ? env.BION_WAKE_ALLOWED_TOOLS.split(',').map((t) => t.trim()).filter(Boolean) : WAKE_ALLOWED_TOOLS
  const resume = st.session_id ? ['--resume', st.session_id] : [] // no known session: a fresh one (the prompt says who it is), never another conversation in the folder
  const cwd = [st.session_cwd, st.cwd].find((d): d is string => !!d && existsSync(d))
  return { cmd: env.BION_CLAUDE_BIN?.trim() || 'claude', args: [...resume, '-p', wakePrompt(agent), '--permission-mode', mode, '--allowedTools', ...allowed], cwd }
}

/** The environment of a wake: the daemon's own, minus any Claude Code session it was started from (a wake is a standalone session), plus BION_AGENT. */
export function wakeEnv(agent: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (!/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(SESSION|CHILD|MESSAGING|SSE_PORT|ENTRYPOINT|EXECPATH))/.test(k)) out[k] = v
  out.BION_AGENT = agent
  return out
}

function defaultSpawn(agent: string, st: AgentStateFile): ChildProcess {
  const w = wakeCommand(st, process.env, agent)
  return spawn(w.cmd, w.args, { cwd: w.cwd, env: wakeEnv(agent), stdio: 'ignore', windowsHide: true }) // no shell: the tool patterns hold ( ) and *, which cmd.exe would mangle
}

async function defaultSend(agent: string, intent: string, note: string, fields: Record<string, string>): Promise<void> {
  const { sendMail } = await import('../cli/mail.js')
  // daemon packets never live-notify (Desk 11 Dec spec, rule A); the FAULT line below is the daemon's only notify
  await sendMail({ from: agent, to: deskFor(agent), intent, refs: [], fields: { ...fields, at: new Date().toISOString() }, note }) // `at`: an identical packet would be dropped as a duplicate
}

async function defaultNotify(line: string): Promise<void> {
  const { liveNotifyTextDetached } = await import('../cli/mail.js')
  liveNotifyTextDetached(line)
}

async function openTask(agent: string, exec: Executor | undefined): Promise<string | null> {
  if (!exec) return null
  const r = await exec.query<{ id: string }>(`SELECT id FROM tasks WHERE owner = $1 AND status IN ('claimed','in_progress') ORDER BY updated DESC LIMIT 1`, [agent])
  return r.rows[0]?.id ?? null
}

/** rule C: an open task of `agent` with no packet from it since the task last changed (a task without a report) */
async function taskWithoutReport(agent: string, exec: Executor | undefined): Promise<string | null> {
  if (!exec) return null
  const r = await exec.query<{ id: string }>(
    `SELECT t.id FROM tasks t WHERE t.owner = $1 AND t.status IN ('claimed','in_progress')
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.sender = $1 AND m.ts >= t.updated)
     ORDER BY t.updated DESC LIMIT 1`,
    [agent],
  )
  return r.rows[0]?.id ?? null
}

/**
 * Desk 11 Dec notify spec, rule C: the daemon's only live-notify. An agent idle over `faultMs` (5 min) with work pending
 * (unread mail, or a task without a report) raises ONE line, "FAULT: idle, <work> pending" (+ "needs interactive session"
 * when a daemon wake already ran in this idle stretch and left the work). No repeat until the fault clears and recurs.
 */
async function faultCheck(ws: WakeState, agent: string, st: AgentStateFile | null, opts: WakeOptions, now: number): Promise<WakeDecision | null> {
  const faultMs = opts.faultMs ?? 5 * 60_000
  const idle = !!st && st.state !== 'working' && st.state !== 'up' && !isAsleep(agent, opts.stateRoot) && now - new Date(st.since).getTime() > faultMs
  const unread = idle ? unreadCount(agent, opts.mailRoot) : 0
  const task = idle ? await taskWithoutReport(agent, opts.exec).catch(() => null) : null
  if (!idle || (!unread && !task)) {
    ws.fault[agent] = ''
    return null
  }
  const work = task ? `${task}` : `${unread} unread mail`
  const wokeSince = (ws.history[agent] ?? []).some((t) => t >= new Date(st!.since).getTime())
  if (ws.fault[agent]) return null // raised once for this fault: no repeat until it clears
  const line = `[${agent}] FAULT: idle, ${work} pending${wokeSince ? ', needs interactive session' : ''}`
  ws.fault[agent] = work
  await (opts.notify ?? defaultNotify)(line).catch(() => {})
  await recordEvent({ kind: 'agent.fault', source: 'daemon:wake', payload: { agent, work, woken: wokeSince }, dedupKey: `agent.fault:${agent}:${now}` }, opts.exec).catch(() => {})
  return { agent, action: 'fault', why: line }
}

export async function wakeTick(ws: WakeState, opts: WakeOptions = {}, now = Date.now()): Promise<WakeDecision[]> {
  const out: WakeDecision[] = []
  const quietMs = opts.quietMs ?? 10 * 60_000
  const cap = opts.capPerHour ?? 3
  const send = opts.sendPacket ?? defaultSend
  for (const agent of opts.agents ?? ['kov', 'kov2', 'kov3']) {
    const skip = (why: string) => out.push({ agent, action: 'skip', why })
    const run = ws.running[agent]
    if (run && run.exitCode === null) { skip('a wake is still running'); continue }
    delete ws.running[agent]
    const st = readState(agent, opts.stateRoot)
    const f = await faultCheck(ws, agent, st, opts, now)
    if (f) console.log(`[daemon] ${f.why}`)
    if (!st) { skip('no state'); continue }
    if (isAsleep(agent, opts.stateRoot)) { skip('sleep flag'); continue }
    if (st.state === 'working' || st.state === 'up') { skip(`state ${st.state}`); continue }
    const quiet = now - new Date(st.since).getTime()
    if (!(quiet > quietMs)) { skip(`quiet ${Math.round(quiet / 1000)} s`); continue }
    const unread = unreadCount(agent, opts.mailRoot)
    // a live mail wait returns within a second of a packet, so waiting-mail with unread mail means the wait is gone; with only an open
    // task it is the intended idle (the agent waits for Desktop's answer)
    const task = st.state === 'waiting-mail' ? null : await openTask(agent, opts.exec)
    if (!unread && !task) { skip('nothing pending'); continue }
    const hist = (ws.history[agent] ?? []).filter((t) => now - t < 3_600_000)
    ws.history[agent] = hist
    if (hist.length >= cap) {
      if (!(ws.capNotifiedAt[agent] && now - ws.capNotifiedAt[agent]! < 3_600_000)) {
        ws.capNotifiedAt[agent] = now
        await recordEvent({ kind: 'agent.wake.cap', source: 'daemon:wake', payload: { agent, wakes: hist.length, unread, task }, dedupKey: `agent.wake.cap:${agent}:${now}` }, opts.exec).catch(() => {})
        await send(agent, 'blocked', `wake cap hit: ${hist.length} wakes in an hour, ${agent} still silent`, { state: st.state, unread: String(unread), task: task ?? 'none' }).catch(() => {})
      }
      out.push({ agent, action: 'cap', why: `${hist.length} wakes this hour` })
      continue
    }
    const child = (opts.spawnWake ?? defaultSpawn)(agent, st)
    ws.running[agent] = child
    hist.push(now)
    if ('on' in child && typeof child.on === 'function') {
      child.on('error', () => {})
      const limit = setTimeout(() => { try { child.kill() } catch { /* gone */ } }, opts.maxRunMs ?? 45 * 60_000)
      limit.unref?.()
      child.on('exit', () => clearTimeout(limit))
    }
    const why = `${st.state} ${Math.round(quiet / 60_000)} min, unread ${unread}${task ? `, task ${task}` : ''}`
    await recordEvent({ kind: 'agent.wake', source: 'daemon:wake', payload: { agent, state: st.state, since: st.since, unread, task, session_id: st.session_id, pid: child.pid ?? null }, dedupKey: `agent.wake:${agent}:${now}` }, opts.exec).catch(() => {})
    await send(agent, 'status', `woke ${agent}: ${why}`, { state: 'woken', unread: String(unread), task: task ?? 'none' }).catch(() => {})
    out.push({ agent, action: 'woke', why })
  }
  return out
}
