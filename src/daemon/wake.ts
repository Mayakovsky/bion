import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { isAsleep, readState, setState, type AgentStateFile } from '../core/agentState.js'
import { recordEvent } from '../core/events.js'
import { deskFor } from '../core/hookPackets.js'
import { headerLine, lastResult, plainText, wakeLogDir } from '../core/wakeLog.js'
import { adoptWorkingWindow, claimLane, laneHolder, releaseRound, tag } from '../core/lane.js'
import { isHeld, isStopped, liveWakeRun, patchWakeRecord, readWakeRecord, standingParks, type WakeProfile, type WakeRun } from '../core/wakeRecord.js'
import { env as bionEnv } from '../env.js'
import { listBox } from '../mailbox/mailbox.js'
import { hold } from '../notify/delivery.js'
import { pushForces } from '../notify/push.js'
import { PUSH_AGENTS } from '../core/guardedPush.js'
import type { Executor } from '../db/pool.js'

const execFileAsync = promisify(execFile)

// Comms hardening H5 (C2, BION-COMMS-HARDENING-KOV-directive.md): the daemon's backstop for a silent implementer. Each tick, an agent
// that has been idle, down, waiting or waiting-mail for over 2 minutes (Forces, 21 Dec 2026; was 10) while it has unread mail (or, unless it is inside a mail wait,
// an open task) is woken: `claude --resume <its session> -p "bion: poll mail and act. You are <agent> ..." --permission-mode default --allowedTools <bion, Read, Edit, Write>` (a fresh session when none is known) in the folder its session started in. One
// `agent.wake` event and a status packet to its Desktop per wake. No limit on wakes per hour (Forces, 21 Dec 2026, msg 5c5a2e21: alarm, never
// block): over 6 in an hour push one line to his phone and the wakes go on. Never while it is working, never while a wake it started is still running, never with the sleep flag set.
// The woken session runs in the normal permission mode with WAKE_ALLOWED_TOOLS only (Desk, 8 Dec 2026).
//
// Comms autonomy (Forces, 21 Dec 2026):
//   - kov, kov2, kov3 and kov4 have the `full` profile: a wake is a whole working round (fresh session, dev toolset, hours). Any other agent is `narrow`.
//   - Every full wake streams its transcript to .bion/wake (wakeLog.ts); `bion watch <agent>` shows it live.
//   - A wake that ends with the same work pending is not repeated: the work is held until something else arrives (wakeRecord.ts).
//   - A task a round parks (`bion task park`) wakes nothing until its stated time or new mail (Desktop, msg 13e8bdfe).
//   - A wake that breaks is retried after 15 min, 1 h, then every 3 h. FAULT, the wake alarm and failure also push to Forces's phone.

export const WAKE_PROMPT = 'bion: poll mail and act'
/** The wake prompt names the agent and its poll command, so a session that starts without context still knows who it is. */
export function wakePrompt(agent: string): string {
  return (
    `${WAKE_PROMPT}. You are ${agent}, woken by the daemon with only the bion CLI and file reads/edits. First run \`bion mail peek --as ${agent}\` (reads without consuming). ` +
    `If any packet needs the screen, ssh, a browser, or anything beyond the bion CLI and file edits, do NOT poll: run \`bion mail defer --as ${agent}\` and stop, leaving the mail unread for the interactive session (the daemon raises a FAULT line and stops waking you for it). ` +
    `Otherwise run \`bion mail poll --as ${agent}\`, act on each packet, and report to Desktop with \`bion mail send --from ${agent}\`.`
  )
}
/** What a woken session may do without a person: the bion CLI (from either shell), and read and edit (incl. write) files in the folder it runs in. */
export const WAKE_ALLOWED_TOOLS = ['Bash(bion:*)', 'PowerShell(bion:*)', 'Read', 'Edit(./**)'] // Edit rules cover every file-writing tool (a Write(...) rule is ignored)

/** Agents whose wakes run a whole round: every Kov (Forces, 21 Dec 2026). Folders are under the dev root; `home` is where the session starts. */
export const FULL_WAKE_AGENTS: Record<string, { home: string; dirs: string[]; identity?: string; consoleTask?: string }> = {
  kov: {
    home: 'emanate', dirs: ['kov', 'bion'], consoleTask: 'BionConsole-kov', // scripts/install-consoles.ps1; kov3's console is a standing one
    // his lane folder's CLAUDE.md only points to kov/CLAUDE.md, and his memory belongs to sessions started in the dev root, so the prompt says who he is
    identity:
      `You are the original Kov: the Ghostcode lane, in the emanate folder you start in, reporting to desktop. Your identity and standing rules are in kov/CLAUDE.md under the dev root: read it first. ` +
      `Then read bion/CLAUDE.md there, and your memory index ~/.claude/projects/C--Users-kidco-dev/memory/MEMORY.md with the notes it lists for the work at hand; the standing rules in them all apply. ` +
      `emanate/fx-core, fx-lab, fx-probe and halo-fxcore are Kov2's lane and Northing is Kov3's: never act there.`,
  },
  kov2: { home: 'kov2', dirs: ['emanate', 'bion'], consoleTask: 'BionConsole-kov2' }, // as his launcher, kov2.cmd
  kov3: { home: 'kov3', dirs: ['Northing', 'bion'] },
  kov4: { home: 'kov4', dirs: ['emote-suite', 'bion'], consoleTask: 'BionConsole-kov4' },
}
/** BION_WAKE_FULL=off (in .env.local, then a daemon restart) turns every full profile back to narrow. */
export function wakeProfile(agent: string, env: NodeJS.ProcessEnv = process.env): WakeProfile {
  return agent in FULL_WAKE_AGENTS && env.BION_WAKE_FULL?.trim().toLowerCase() !== 'off' ? 'full' : 'narrow'
}
/** acceptEdits plus this list; anything else (browser, connectors, desktop control) is refused, never asked. Not bypassPermissions. */
export const FULL_ALLOWED_TOOLS = ['Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'Glob', 'Grep']
/** Guard rails under the lane rules: no raw push (kov3's standing authority is `bion lane push`, core/guardedPush.ts), no remote, no nested claude, no restart of the daemon that owns this process. */
export const FULL_DENIED_TOOLS = ['git push', 'git remote add', 'gh', 'claude', 'schtasks /end /tn BionDaemon'].flatMap((c) => [`Bash(${c}:*)`, `PowerShell(${c}:*)`])

export function fullWakePrompt(agent: string): string {
  return (
    `${WAKE_PROMPT}. You are ${agent}, launched by the Bion daemon for a full unattended round: nobody is at the keyboard, and a question on screen reaches no one. ` +
    `${FULL_WAKE_AGENTS[agent]?.identity ?? 'Read CLAUDE.md for who you are and your standing rules; they all apply.'} Check the time first and obey any stop time or hold in your directives: past a stop time you do no work, you say so by mail. ` +
    `Look at \`git status\` in your repos before editing: uncommitted work may be a round that was cut off, or someone else's. ` +
    `Then run \`bion mail poll --as ${agent}\`, carry out each directive, and also any open task of yours that an earlier session left unfinished and nothing puts on hold. When you leave a task open on purpose until a later time or event, park it so the daemon does not wake you for it: \`bion task park <task id> --until <HH:MM> --why "<what it waits for>"\` (no --until: until new mail). ` +
    `Many old tasks were finished but never closed: look for the report before you take one up, and do not restart one untouched for over 3 days; name it to your desk instead. ` +
    `If you need an answer or a person, send \`bion mail send --from ${agent} --to ${deskFor(agent)} --intent question\` (or blocked) and stop. ` +
    (PUSH_AGENTS.includes(agent) ? `You have standing authority to push the bion repository, and only that one, with \`bion lane push ${agent} --directive <id>\`: it scans, tests, tells Forces's phone and logs by itself; when it refuses, nothing goes up and you say why in your report. ` : '') +
    `You may not ${PUSH_AGENTS.includes(agent) ? 'push in any other way' : 'push'} or use gh; when a directive approves one, ask Forces for it: \`bion lane ask ${agent} --action "git push origin main" --in <repo> --why "<who approved it, and why>"\` (a gh command and restart-daemon work the same way). It goes to Forces's phone as YES and NO, and the daemon runs it on YES; never wait for a yes typed in this console, nobody can type in it. Say so in your report, and go on. ` +
    `Only when a mail from your desk carries the field restart-grant=yes, a daemon restart needs no tap: run \`bion lane restart ${agent} --grant <mail id>\` after your report; the daemon restarts itself once this round has ended. ` +
    `Report as your rules say, then close each finished task with \`--intent done --field task=<task id>\`. If the typed notify fails, the phone push goes out and the daemon types the line later: do not send it again. ` +
    `Never restart the BionDaemon task (this session runs inside it) and never start another claude process. Poll once more before you finish.`
  )
}

export interface WakeOptions {
  agents?: string[]
  /** How long the agent must have been quiet. Default 2 minutes. */
  quietMs?: number
  /** More wakes than this per agent in a rolling hour push an alarm to the phone; they never stop a wake. Default 6. */
  alarmPerHour?: number
  stateRoot?: string
  mailRoot?: string
  exec?: Executor
  /** Starts the wake; tests replace it. Default: the claude CLI (see wakeCommand). */
  spawnWake?: (agent: string, st: AgentStateFile, profile: WakeProfile, task: string | null, session: string) => WakeChild
  /** Sends a packet as `agent` to its Desktop; tests replace it. Default: the mail CLI's sendMail. */
  sendPacket?: (agent: string, intent: string, note: string, fields: Record<string, string>) => Promise<void>
  /** Kill a wake that runs longer than this. Default 45 minutes. */
  maxRunMs?: number
  /** The same for a full wake. Default 6 hours (BION_WAKE_FULL_MAX_MIN overrides). */
  fullMaxRunMs?: number
  /** A working/up state no hook has touched for this long is a dead session. Default 90 minutes. */
  staleMs?: number
  /** Overrides the profile lookup (tests). */
  profileFor?: (agent: string) => WakeProfile
  /** Is the claude CLI present with the flags a wake uses? A reason when not. Default: runs it; skipped when spawnWake is given. */
  preflight?: (profile: WakeProfile) => Promise<string | null>
  /** Phone push; tests replace it. Default: pushForces. */
  push?: (title: string, message: string, dedupKey: string) => Promise<void>
  /** Start nothing new: a daemon restart is waiting (restart.ts). Running wakes are still followed to their end. */
  hold?: boolean
  /** FAULT threshold (rule C): idle this long with work pending. Default 5 minutes. */
  faultMs?: number
  /** Sends the FAULT live-notify line; tests replace it. Default: scripts/live-notify.ps1 in the background. */
  notify?: (line: string) => Promise<void>
}

/** A started wake: the child process, plus (full wakes) the session id it was given and its log. */
export type WakeChild = (ChildProcess | { pid?: number; exitCode: number | null; signalCode?: string | null }) & { wakeSession?: string; wakeLog?: string; timedOut?: boolean }

export interface WakeState {
  history: Record<string, number[]>
  /** when each agent's wake alarm was last pushed: once an hour at most */
  alarmedAt: Record<string, number>
  running: Record<string, WakeChild>
  /** rule C: the fault each agent was last notified for ('' = none open); a fault notifies once, again only after it clears */
  fault: Record<string, string>
  /** a round is being started, or stopped (stop.ts), for this agent right now: the other of the two keeps off */
  launching: Record<string, boolean>
  stopping: Record<string, boolean>
}

export function createWakeState(): WakeState {
  return { history: {}, alarmedAt: {}, running: {}, fault: {}, launching: {}, stopping: {} }
}

export interface WakeDecision {
  agent: string
  action: 'skip' | 'woke' | 'fault' | 'failed'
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

/** A full wake: always a fresh session (a resumed one drags hours of stale context, and may be open in someone's terminal), given its id up front. */
export function fullWakeCommand(agent: string, sessionId: string, env: NodeJS.ProcessEnv = process.env, devRoot = bionEnv.devRoot): { cmd: string; args: string[]; cwd: string } {
  const spec = FULL_WAKE_AGENTS[agent]!
  return {
    cmd: env.BION_CLAUDE_BIN?.trim() || 'claude',
    args: [
      '-p', fullWakePrompt(agent), '--session-id', sessionId, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--add-dir', ...spec.dirs.map((d) => join(devRoot, d)),
      '--allowedTools', ...FULL_ALLOWED_TOOLS, '--disallowedTools', ...FULL_DENIED_TOOLS,
    ],
    cwd: join(devRoot, spec.home),
  }
}

/** The only BION_ settings a session gets from the daemon: where things are. Everything else (logins, phone topic, modes) stays behind (R9, 21 Dec 2026). */
const SESSION_VARS = new Set(['BION_REPO', 'BION_DEV_ROOT', 'BION_STATE_DIR', 'BION_MAIL_ROOT', 'BION_WAKE_DIR', 'BION_LIVE_NOTIFY', 'BION_PGBIN'])
/** A secret by its name: a token, key, password or credential. SUPABASE_ACCESS_TOKEN is a Windows user variable, so the daemon has it and rounds got it (ruling ef2c4af3, 21 Dec 2026). */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|_PAT)$/i
/** Secrets a session needs: only Claude's own subscription login, if it is ever given as a variable (today it lives in a file). Add a name here only with Desktop's word. */
export const SESSION_SECRET_NEEDS = new Set<string>(['CLAUDE_CODE_OAUTH_TOKEN'])
export function isSessionSecret(name: string): boolean {
  return SECRET_NAME.test(name) && !SESSION_SECRET_NEEDS.has(name)
}
/** The environment of a wake: what a window opened by hand would have, minus any Claude Code session the daemon was started from (a wake is a standalone session) and any secret not on the need list, plus BION_AGENT. */
export function wakeEnv(agent: string, env: NodeJS.ProcessEnv = process.env, profile: WakeProfile = 'narrow'): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) {
    if (isSessionSecret(k)) continue
    if (/^BION_/i.test(k) ? SESSION_VARS.has(k) : !/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(SESSION|CHILD|MESSAGING|SSE_PORT|ENTRYPOINT|EXECPATH))/.test(k)) out[k] = v
  }
  out.BION_AGENT = agent
  if (profile === 'full') out.BION_WAKE = 'full' // its hooks act for the agent (hookInput.isPrimarySession)
  return out
}

function defaultSpawn(agent: string, st: AgentStateFile, profile: WakeProfile, task: string | null, id: string): WakeChild {
  if (profile === 'narrow') {
    const w = wakeCommand(st, process.env, agent)
    return spawn(w.cmd, w.args, { cwd: w.cwd, env: wakeEnv(agent), stdio: 'ignore', windowsHide: true }) // no shell: the tool patterns hold ( ) and *, which cmd.exe would mangle
  }
  const w = fullWakeCommand(agent, id)
  const dir = wakeLogDir()
  mkdirSync(dir, { recursive: true })
  const log = join(dir, `${agent}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)
  const fd = openSync(log, 'a')
  try {
    writeSync(fd, headerLine(agent, task, new Date().toISOString()))
    const child = spawn(w.cmd, w.args, { cwd: w.cwd, env: wakeEnv(agent, process.env, 'full'), stdio: ['ignore', fd, fd], windowsHide: true })
    const win = FULL_WAKE_AGENTS[agent]?.consoleTask
    if (win) execFile('schtasks', ['/run', '/tn', win], { windowsHide: true }, () => {}) // only a window: a round never depends on it
    return Object.assign(child, { wakeSession: id, wakeLog: log })
  } finally {
    closeSync(fd) // the child has its own handle
  }
}

const NEEDED_FLAGS: Record<WakeProfile, string[]> = {
  narrow: ['--print', '--resume', '--permission-mode', '--allowedTools'],
  full: ['--print', '--session-id', '--output-format', '--verbose', '--permission-mode', '--allowedTools', '--disallowedTools', '--add-dir'],
}
/** The flags of `profile` that a `claude --help` text no longer lists. */
export function missingFlags(help: string, profile: WakeProfile): string[] {
  return NEEDED_FLAGS[profile].filter((f) => !new RegExp(`${f}(?![\\w-])`).test(help))
}
const checkedVersions = new Set<string>()
/** The CLI updates itself: before a wake, make sure it runs, and once per version that it still has the flags a wake uses. */
async function defaultPreflight(profile: WakeProfile): Promise<string | null> {
  const bin = process.env.BION_CLAUDE_BIN?.trim() || 'claude'
  try {
    const version = (await execFileAsync(bin, ['--version'], { timeout: 30_000, windowsHide: true })).stdout.trim()
    const key = `${profile} ${version}`
    if (checkedVersions.has(key)) return null
    const missing = missingFlags((await execFileAsync(bin, ['--help'], { timeout: 30_000, windowsHide: true })).stdout, profile)
    if (missing.length) return `claude ${version} no longer has ${missing.join(' ')}`
    checkedVersions.add(key)
    return null
  } catch (err) {
    return `claude CLI does not run (${(err as { code?: string }).code ?? (err as Error).name})`
  }
}

/** Why a finished wake failed, or null when it ran to its end. A full wake's log ends in the CLI's `result` line. */
export function wakeFailure(child: WakeChild): string | null {
  if (child.timedOut) return 'ran past its time limit and was stopped'
  let text = ''
  if (child.wakeLog) { try { text = readFileSync(child.wakeLog, 'utf8') } catch { /* unreadable: judged by the exit code */ } }
  const result = lastResult(text)
  const signal = (child as { signalCode?: string | null }).signalCode
  if (!signal && child.exitCode === 0 && !result?.is_error) return null
  const said = typeof result?.result === 'string' ? result.result : plainText(text)
  if (/usage limit|rate limit|limit reached|hit your .*limit/i.test(said)) return 'usage limit reached'
  if (/\/login|log ?in again|oauth|authenticat|invalid api key|\b401\b/i.test(said)) return 'Claude sign-in expired: run claude and /login'
  return signal ? `killed (${signal})` : `claude exited with code ${child.exitCode}`
}

function hasResult(log: string): boolean {
  try { return !!lastResult(readFileSync(log, 'utf8')) } catch { return false }
}

const finished = (c: WakeChild): boolean => c.exitCode !== null || !!(c as { signalCode?: string | null }).signalCode // a killed child has a signal and no exit code

/** child.kill() ends only claude.exe on Windows; the shells and builds it started would live on. */
function killTree(child: WakeChild): void {
  child.timedOut = true
  if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
  else if ('kill' in child) { try { child.kill() } catch { /* gone */ } }
}

const RETRY_MS = [15 * 60_000, 60 * 60_000, 3 * 60 * 60_000]

/** The daemon's own packets: they never live-notify (Desk 11 Dec spec, rule A). Its only notifies are the FAULT line below and sendPhoneAnswer. */
export async function defaultSend(agent: string, intent: string, note: string, fields: Record<string, string>): Promise<void> {
  const { sendMail } = await import('../cli/mail.js')
  await sendMail({ from: agent, to: deskFor(agent), intent, refs: [], fields: { ...fields, 'sent-by': `${agent}/daemon`, at: new Date().toISOString() }, note }) // `at`: an identical packet would be dropped as a duplicate
}

/** Forces's answer to an ask, given on the phone. It is content, not a daemon packet: the Desk's next step waits for it (Desk mail 63e4b952,
 *  26 Dec 2026: the first one came silently, and Desk and Kov each waited for the other). So its line is owed like that of any report, and the
 *  daemon's next tick types it. `pushKey`: the phone push of the same outcome, which counts as this notice's second leg. */
export async function sendPhoneAnswer(agent: string, note: string, fields: Record<string, string>, pushKey: string): Promise<void> {
  const { sendMail, liveNotifyLine } = await import('../cli/mail.js')
  const at = new Date().toISOString()
  const args = { from: agent, to: deskFor(agent), intent: 'report', refs: [], fields: { ...fields, 'sent-by': `${agent}/phone`, at }, note } // not .../daemon: the backstop covers it too
  const r = await sendMail(args), line = liveNotifyLine(args, r.message.id)
  if (line) hold({ id: r.message.id, from: agent, to: args.to, intent: args.intent, line, at, pushKey, packet: basename(r.path) })
}

async function defaultNotify(line: string): Promise<void> {
  const { liveNotifyTextDetached } = await import('../cli/mail.js')
  liveNotifyTextDetached(line)
}

/** Open tasks of `agent`, newest first, without the ones a round has parked (wakeRecord.ts: parkTask). */
async function openTasks(agent: string, exec: Executor | undefined, where: { stateRoot?: string; mailRoot?: string }, now: number, sql = ''): Promise<string[]> {
  if (!exec) return []
  const r = await exec.query<{ id: string }>(`SELECT t.id FROM tasks t WHERE t.owner = $1 AND t.status IN ('claimed','in_progress')${sql} ORDER BY t.updated DESC`, [agent])
  const ids = r.rows.map((x) => x.id)
  const all = sql ? (await exec.query<{ id: string }>(`SELECT id FROM tasks WHERE owner = $1 AND status IN ('claimed','in_progress')`, [agent])).rows.map((x) => x.id) : ids
  const parked = standingParks(agent, unreadIds(agent, where.mailRoot), where.stateRoot, now, all)
  return ids.filter((id) => !parked.has(id))
}

async function openTask(agent: string, exec: Executor | undefined, where: { stateRoot?: string; mailRoot?: string } = {}, now = Date.now()): Promise<string | null> {
  return (await openTasks(agent, exec, where, now))[0] ?? null
}

/** rule C: an open task of `agent` with no packet from it since the task last changed (a task without a report); parked ones excepted */
async function taskWithoutReport(agent: string, exec: Executor | undefined, where: { stateRoot?: string; mailRoot?: string } = {}, now = Date.now()): Promise<string | null> {
  const sql = ` AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.sender = $1 AND m.ts >= t.updated)`
  return (await openTasks(agent, exec, where, now, sql))[0] ?? null
}

const unreadIds = (agent: string, mailRoot?: string): string[] => {
  try { return listBox(agent, 'unread', mailRoot).map((p) => basename(p, '.md')).sort() } catch { return [] }
}

/** When the agent went quiet, or null while it is at work. working/up with no hook for `staleMs` is a session that died without a word. */
function quietSince(st: AgentStateFile, profile: WakeProfile, staleMs: number, now: number): { at: number; stale: boolean } | null {
  if (st.state === 'working' || st.state === 'up') {
    const ts = new Date(st.ts).getTime()
    if (now - ts > staleMs) return { at: ts, stale: true }
    // an opened terminal nobody has typed in is not at work: it must not keep a full-profile agent from its mail
    return st.state === 'up' && profile === 'full' ? { at: new Date(st.since).getTime(), stale: false } : null
  }
  return { at: new Date(st.since).getTime(), stale: false }
}

/** An interactive session stopped at a permission question has work half done: a second session must not start beside it. */
const atPermissionPrompt = (st: AgentStateFile): boolean => st.state === 'waiting' && !!st.why?.startsWith('permission_prompt')

/**
 * Desk 11 Dec notify spec, rule C: an agent idle over `faultMs` (5 min) with work pending (unread mail, or a task without a
 * report) raises ONE line, "FAULT: idle, <work> pending", typed and pushed to the phone. No repeat until it clears and recurs.
 * A full-profile agent is about to be woken for that same work, so it faults only when waking cannot help (`needs`).
 */
async function faultCheck(ws: WakeState, agent: string, st: AgentStateFile | null, opts: WakeOptions, now: number, profile: WakeProfile, needs: string | null): Promise<WakeDecision | null> {
  const faultMs = opts.faultMs ?? 5 * 60_000
  const q = st && !isAsleep(agent, opts.stateRoot) ? quietSince(st, profile, opts.staleMs ?? 90 * 60_000, now) : null
  const idle = !!q && now - q.at > faultMs
  const unread = idle ? unreadIds(agent, opts.mailRoot).length : 0
  const task = idle ? await taskWithoutReport(agent, opts.exec, opts, now).catch(() => null) : null
  if (!idle || (!unread && !task)) {
    ws.fault[agent] = ''
    return null
  }
  if (profile === 'full' && !needs) return null
  const work = task ? `${task}` : `${unread} unread mail`
  const wokeSince = (ws.history[agent] ?? []).some((t) => t >= q!.at)
  if (ws.fault[agent]) return null // raised once for this fault: no repeat until it clears
  const line = `[${agent}] FAULT: ${q!.stale ? 'session silent' : 'idle'}, ${work} pending${needs ? `, ${needs}` : wokeSince ? ', needs interactive session' : ''}`
  ws.fault[agent] = work
  await (opts.notify ?? defaultNotify)(line).catch(() => {})
  if (!needs?.startsWith('wake failed')) await push(opts, `Bion FAULT: ${agent}`, // a failure pushed when it happened
    line, `notify:agent.fault:${agent}:${now}`)
  await recordEvent({ kind: 'agent.fault', source: 'daemon:wake', payload: { agent, work, woken: wokeSince, needs }, dedupKey: `agent.fault:${agent}:${now}` }, opts.exec).catch(() => {})
  return { agent, action: 'fault', why: line }
}

async function push(opts: WakeOptions, title: string, message: string, dedupKey: string): Promise<void> {
  const f = opts.push ?? ((t: string, m: string, k: string) => pushForces({ title: t, message: m, priority: 4, tags: ['bion', 'warning'] }, k))
  await f(title, message, dedupKey).catch(() => {})
}

async function recordFailure(agent: string, why: string, opts: WakeOptions, now: number): Promise<void> {
  const count = (readWakeRecord(agent, opts.stateRoot).fail?.count ?? 0) + 1
  const until = new Date(now + RETRY_MS[Math.min(count, RETRY_MS.length) - 1]!).toISOString()
  patchWakeRecord(agent, { run: undefined, fail: { count, until, why } }, opts.stateRoot)
  await recordEvent({ kind: 'agent.wake.failed', source: 'daemon:wake', payload: { agent, why, count, until }, dedupKey: `agent.wake.failed:${agent}:${now}` }, opts.exec).catch(() => {})
  if (count === 1) await push(opts, `Bion: ${agent} wake failed`, `${why}. Next try ${until}.`, `notify:agent.wake.failed:${agent}:${now}`) // once per streak
}

/** Settle a wake that has ended: a failure backs off; one that left the same work pending holds it. */
async function settle(agent: string, run: WakeRun, child: WakeChild | null, opts: WakeOptions, now: number): Promise<string | null> {
  const ids = unreadIds(agent, opts.mailRoot), task = await openTask(agent, opts.exec, opts, now).catch(() => run.task)
  releaseRound(agent, opts.stateRoot)
  // no child: it ended while the daemon was down. A full wake that finished left its JSON result in the log; without one it was cut off
  const failure = child ? wakeFailure(child) : run.log ? (hasResult(run.log) ? wakeFailure({ exitCode: 0, wakeLog: run.log }) : 'cut off by a daemon restart or reboot') : null
  // its SessionEnd hook normally says "down"; a killed or broken wake never got to
  const st = readState(agent, opts.stateRoot)
  if (run.sessionId && st?.session_id === run.sessionId && st.state !== 'down') {
    await setState(agent, 'down', { why: failure ? `wake failed: ${failure}` : 'wake ended', stateRoot: opts.stateRoot, mailRoot: opts.mailRoot, exec: opts.exec })
  }
  if (failure) {
    await recordFailure(agent, failure, opts, now)
    return failure
  }
  const same = (ids.length > 0 || !!task) && ids.join() === run.ids.join() && task === run.task
  patchWakeRecord(agent, {
    run: undefined, fail: undefined,
    ...(same ? { hold: { ids, task, at: new Date(now).toISOString(), by: 'daemon' as const, profile: run.profile, why: 'a wake left it as it was' } } : {}),
  }, opts.stateRoot)
  return null
}

export async function wakeTick(ws: WakeState, opts: WakeOptions = {}, now = Date.now()): Promise<WakeDecision[]> {
  const out: WakeDecision[] = []
  const quietMs = opts.quietMs ?? 2 * 60_000
  const alarmAt = opts.alarmPerHour ?? 6
  const send = opts.sendPacket ?? defaultSend
  for (const agent of opts.agents ?? ['kov', 'kov2', 'kov3', 'kov4']) {
    const skip = (why: string) => out.push({ agent, action: 'skip', why })
    const profile = (opts.profileFor ?? wakeProfile)(agent)
    if (ws.stopping[agent]) { skip('being stopped'); continue }
    const child = ws.running[agent]
    if (child && !finished(child)) { skip('a wake is still running'); continue }
    if (!child && liveWakeRun(agent, opts.stateRoot, now)) { skip('a wake from before the daemon restarted is still running'); continue }
    const ended = readWakeRecord(agent, opts.stateRoot).run
    if (ended) {
      const failure = await settle(agent, ended, child ?? null, opts, now)
      if (failure) out.push({ agent, action: 'failed', why: failure })
    }
    delete ws.running[agent]
    adoptWorkingWindow(agent, opts.stateRoot, now) // a window mid-task when the round ended
    const lane = laneHolder(agent, opts.stateRoot, now)
    const st = readState(agent, opts.stateRoot)
    const ids = unreadIds(agent, opts.mailRoot)
    // a live mail wait returns within a second of a packet, so waiting-mail with unread mail means the wait is gone; with only an open
    // task it is the intended idle (the agent waits for Desktop's answer)
    // (a wait lasts minutes; for a full-profile agent one that is half an hour old is a dead session, not an intended idle)
    const inWait = st?.state === 'waiting-mail' && !(profile === 'full' && now - new Date(st.since).getTime() > 30 * 60_000)
    const task = !st || inWait ? null : await openTask(agent, opts.exec, opts, now)
    const rec = readWakeRecord(agent, opts.stateRoot)
    if (isStopped(rec.hold, ids)) { ws.fault[agent] = ''; skip(rec.hold!.why); continue } // his Desk wants him still: no wake, no FAULT
    // what a narrow wake could not do is no reason to keep a full one from it
    const outgrown = profile === 'full' && rec.hold?.by === 'daemon' && rec.hold.profile !== 'full'
    const held = !outgrown && isHeld(rec.hold, ids, task) && (ids.length > 0 || !!task)
    const backoff = !!rec.fail && now < new Date(rec.fail.until).getTime()
    const needs = held ? 'needs interactive session' : backoff ? `wake failed: ${rec.fail!.why}` : st && atPermissionPrompt(st) ? 'stopped at a permission question'
      : lane && st?.state === 'waiting' ? 'its window waits on a person' : lane?.sticky ? 'its window took the lane (bion lane release)' : null
    const f = await faultCheck(ws, agent, st, opts, now, profile, needs)
    if (f) { console.log(`[daemon] ${f.why}`); if (profile === 'full') out.push(f) }
    if (!st) { skip('no state'); continue }
    if (isAsleep(agent, opts.stateRoot)) { skip('sleep flag'); continue }
    const q = quietSince(st, profile, opts.staleMs ?? 90 * 60_000, now)
    if (!q || (q.stale && profile === 'narrow')) { skip(`state ${st.state}`); continue }
    const quiet = now - q.at
    if (!(quiet > quietMs)) { skip(`quiet ${Math.round(quiet / 1000)} s`); continue }
    if (!ids.length && !task) { skip('nothing pending'); continue }
    if (held) { skip(`held: ${rec.hold!.why}`); continue }
    if (opts.hold) { skip('a daemon restart is waiting'); continue }
    if (backoff) { skip(`failed ${rec.fail!.count}x, next try ${rec.fail!.until}`); continue }
    if (profile === 'full' && atPermissionPrompt(st)) { skip('interactive session at a permission question'); continue }
    if (lane) { skip(`${tag(agent, lane)} holds the lane`); continue }
    const unread = ids.length
    const hist = (ws.history[agent] ?? []).filter((t) => now - t < 3_600_000)
    ws.history[agent] = hist
    ws.launching[agent] = true
    try {
    const unfit = await (opts.preflight ?? (opts.spawnWake ? async () => null : defaultPreflight))(profile)
    if (unfit) {
      await recordFailure(agent, unfit, opts, now)
      out.push({ agent, action: 'failed', why: unfit })
      continue
    }
    if (isAsleep(agent, opts.stateRoot)) { skip('sleep flag'); continue } // set while the check above ran
    if (ws.stopping[agent] || isStopped(readWakeRecord(agent, opts.stateRoot).hold, unreadIds(agent, opts.mailRoot))) { skip('just stopped'); continue }
    const session = randomUUID()
    if (profile === 'full') { // claimed before the start: a window that is typed in from here on is told so
      const c = claimLane(agent, { session, kind: 'round' }, { root: opts.stateRoot, now })
      if (!c.ok) { skip(`${tag(agent, c.holder)} holds the lane`); continue }
    }
    let started: WakeChild
    try { started = (opts.spawnWake ?? defaultSpawn)(agent, st, profile, task, session) } catch (err) { releaseRound(agent, opts.stateRoot); throw err }
    const maxRunMs = profile === 'full' ? opts.fullMaxRunMs ?? (Number(process.env.BION_WAKE_FULL_MAX_MIN) || 360) * 60_000 : opts.maxRunMs ?? 45 * 60_000
    ws.running[agent] = started
    hist.push(now)
    patchWakeRecord(agent, { hold: undefined, run: { pid: started.pid ?? 0, startedAt: new Date(now).toISOString(), maxRunMs, profile, sessionId: started.wakeSession ?? null, log: started.wakeLog ?? null, ids, task } }, opts.stateRoot)
    delete ws.launching[agent] // it can be seen, and stopped, from here on
    if ('on' in started && typeof started.on === 'function') {
      started.on('error', () => {})
      const limit = setTimeout(() => killTree(started), maxRunMs)
      limit.unref?.()
      started.on('exit', () => clearTimeout(limit))
    }
    const why = `${st.state} ${Math.round(quiet / 60_000)} min, unread ${unread}${task ? `, task ${task}` : ''}${profile === 'full' ? ', full round' : ''}`
    await recordEvent({ kind: 'agent.wake', source: 'daemon:wake', payload: { agent, profile, state: st.state, since: st.since, unread, task, session_id: started.wakeSession ?? st.session_id, pid: started.pid ?? null }, dedupKey: `agent.wake:${agent}:${now}` }, opts.exec).catch(() => {})
    await send(agent, 'status', `woke ${agent}: ${why}`, { state: 'woken', unread: String(unread), task: task ?? 'none' }).catch(() => {})
    out.push({ agent, action: 'woke', why })
    if (hist.length > alarmAt && !(now - (ws.alarmedAt[agent] ?? -Infinity) < 3_600_000)) {
      ws.alarmedAt[agent] = now
      await recordEvent({ kind: 'agent.wake.alarm', source: 'daemon:wake', payload: { agent, wakes: hist.length, unread, task }, dedupKey: `agent.wake.alarm:${agent}:${now}` }, opts.exec).catch(() => {})
      await push(opts, `Bion: ${agent} woken ${hist.length} times`, `${agent} was woken ${hist.length} times in the last hour. Nothing is blocked.`, `notify:agent.wake.alarm:${agent}:${now}`)
    }
    } finally { delete ws.launching[agent] }
  }
  return out
}
