import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { readState, stateDir, writeStateFile, type AgentStateFile } from './agentState.js'
import { fieldValue, shortNote } from './hookPackets.js'
import { newestLog, parseLine, readResult, wakeLogDir } from './wakeLog.js'
import { liveWakeRun, pidAlive } from './wakeRecord.js'

// The lane lock (ruling ef03b037, 21 Dec 2026): two sessions of one agent can be open at once, a person's window and a round
// the daemon launched. One of them at a time holds the agent's lane, by session id: only the holder polls, sends or changes
// the agent's state. The other is told what the holder is doing, and may be asked for one named thing (a push, `gh`).
//
//   <agent>.lane.json          the holder
//   <agent>.asks.json          what a round asked the window to do
//   sessions/<agent>/<id>.json the state of each session; <agent>.json stays the agent's own, i.e. the holder's
//
// A window holds the lane while it works (a prompt or a tool call takes it, the end of the turn gives it back), so an idle
// window never keeps mail waiting. A takeover holds until `bion lane release` or the end of the window. A live full wake is
// the holder whatever lane.json says: a round started by an older daemon never wrote one.

export type SessionKind = 'window' | 'round'
export interface Caller {
  session: string
  kind: SessionKind
  pid?: number | null
}
export interface LaneHolder extends Caller {
  since: string
  /** Last sign of life from a hook. */
  seen: string
  /** A takeover: kept between turns. */
  sticky?: boolean
}
export interface Ask {
  id: string
  /** The one named action: a `git push`, a `gh` command, or restart-daemon. */
  action: string
  cwd: string | null
  why: string
  from: string
  at: string
  status: 'open' | 'done' | 'refused'
  result?: string
  /** Approval by a tap on Forces's phone (daemon/approvals.ts). wanted: the daemon is to send it; offered: it is on the phone;
   *  expired or spent: over, and only `bion lane phone` sends it again. Nothing here approves anything: what counts is in the daemon's memory. */
  phone?: 'wanted' | 'offered' | 'expired' | 'spent'
  /** When `phone` last changed. */
  phoneAt?: string
}

/** A holder no hook has touched for this long is a session that died, or was interrupted, without a word. */
const STALE_MS = 90 * 60_000
/** Between the daemon's claim for a round and the record of its pid. */
const LAUNCH_MS = 60_000
const SESSION_KEEP_MS = 7 * 24 * 60 * 60_000

export const shortId = (session: string): string => session.slice(0, 8)
export const tag = (agent: string, who: Pick<Caller, 'session' | 'kind'> | null): string => (who ? `${agent}/${who.kind} ${shortId(who.session)}` : agent)

/** The Claude Code session this process runs in, or null in a person's own shell and in the daemon. */
export function callerFromEnv(env: NodeJS.ProcessEnv = process.env, session = env.CLAUDE_CODE_SESSION_ID?.trim()): Caller | null {
  if (!session) return null
  const e = env.CLAUDE_CODE_ENTRYPOINT
  const pid = Number(env.CLAUDE_PID)
  return { session, kind: env.BION_WAKE === 'full' || (e && e !== 'cli') ? 'round' : 'window', pid: Number.isInteger(pid) && pid > 0 ? pid : null }
}

// ---------- files ----------

const file = (agent: string, what: string, root?: string): string => join(stateDir(root), `${agent}.${what}`)
function readJson<T>(p: string): T | null {
  try { return JSON.parse(readFileSync(p, 'utf8')) as T } catch { return null }
}
function writeJson(p: string, v: unknown): void {
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${randomUUID()}.tmp`, text = JSON.stringify(v, null, 2) + '\n'
  writeFileSync(tmp, text, 'utf8')
  try { renameSync(tmp, p) } catch { // a reader had it open (Windows)
    writeFileSync(p, text, 'utf8')
    rmSync(tmp, { force: true })
  }
}
const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/** Runs `fn` as the only process changing this agent's lane files. */
function locked<T>(agent: string, root: string | undefined, fn: () => T): T {
  const p = file(agent, 'lane.lock', root)
  mkdirSync(dirname(p), { recursive: true })
  for (let i = 0; ; i++) {
    try { closeSync(openSync(p, 'wx')); break } catch {
      try { if (Date.now() - statSync(p).mtimeMs > 10_000) { rmSync(p, { force: true }); continue } } catch { /* just released */ }
      if (i > 200) throw new Error(`${agent}'s lane file is locked by another process`)
      sleep(10)
    }
  }
  try { return fn() } finally { rmSync(p, { force: true }) }
}

// ---------- the holder ----------

/** Who holds `agent`'s lane now, or null. */
export function laneHolder(agent: string, root?: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): LaneHolder | null {
  const run = liveWakeRun(agent, root, now, alive)
  if (run?.profile === 'full' && run.sessionId) return { session: run.sessionId, kind: 'round', pid: run.pid, since: run.startedAt, seen: run.startedAt }
  const h = readJson<{ holder?: LaneHolder }>(file(agent, 'lane.json', root))?.holder
  if (!h) return null
  const age = now - new Date(h.seen).getTime()
  if (h.kind === 'round') return age < LAUNCH_MS ? h : null
  if (h.pid && !alive(h.pid)) return null
  return age < (h.sticky ? 24 * 60 * 60_000 : STALE_MS) ? h : null
}

/** The holder, when it is some other session than `session`. */
export function heldByOther(agent: string, session: string | undefined, root?: string, now = Date.now()): LaneHolder | null {
  const h = laneHolder(agent, root, now)
  return h && h.session !== session ? h : null
}

/** Take the lane, or confirm it is held already. Never takes it from another session unless `force` (a takeover). */
export function claimLane(agent: string, who: Caller, opts: { root?: string; now?: number; sticky?: boolean; force?: boolean } = {}): { ok: boolean; holder: LaneHolder } {
  const now = opts.now ?? Date.now()
  return locked(agent, opts.root, () => {
    const h = laneHolder(agent, opts.root, now)
    if (h && h.session !== who.session && !opts.force) return { ok: false, holder: h }
    const mine = h?.session === who.session ? h : null
    const next: LaneHolder = {
      session: who.session, kind: who.kind, pid: who.pid ?? mine?.pid ?? null, since: mine?.since ?? new Date(now).toISOString(),
      seen: new Date(now).toISOString(), ...(opts.sticky || mine?.sticky ? { sticky: true } : {}),
    }
    writeJson(file(agent, 'lane.json', opts.root), { holder: next })
    return { ok: true, holder: next }
  })
}

/** Give the lane back. Only the holder's own; a takeover's hold only with `force`. */
export function releaseLane(agent: string, session: string | undefined, opts: { root?: string; force?: boolean } = {}): boolean {
  const p = file(agent, 'lane.json', opts.root)
  if (!session || !existsSync(p)) return false
  return locked(agent, opts.root, () => {
    const h = readJson<{ holder?: LaneHolder }>(p)?.holder
    if (!h || h.session !== session || (h.sticky && !opts.force)) return false
    writeJson(p, { holder: null })
    return true
  })
}

/** The daemon's: whatever round lane.json still names has ended. */
export function releaseRound(agent: string, root?: string): void {
  const h = readJson<{ holder?: LaneHolder }>(file(agent, 'lane.json', root))?.holder
  if (h?.kind === 'round') releaseLane(agent, h.session, { root, force: true })
}

// ---------- the state of each session ----------

export interface SessionStateFile extends AgentStateFile {
  kind?: SessionKind
  pid?: number | null
  /** The last ended round this window was told about. */
  round_seen?: string | null
}
const sessionDir = (agent: string, root?: string): string => join(stateDir(root), 'sessions', agent)
const sessionPath = (agent: string, session: string, root?: string): string => join(sessionDir(agent, root), `${session.replace(/[^\w-]/g, '_')}.json`)

export const readSession = (agent: string, session: string, root?: string): SessionStateFile | null => readJson(sessionPath(agent, session, root))
export function patchSession(agent: string, session: string, patch: Partial<SessionStateFile>, root?: string): void {
  writeJson(sessionPath(agent, session, root), { ...readSession(agent, session, root), ...patch, agent, session_id: session })
}
export function pruneSessions(agent: string, root?: string, now = Date.now()): void {
  const dir = sessionDir(agent, root)
  if (!existsSync(dir)) return
  for (const f of readdirSync(dir)) {
    try { if (now - statSync(join(dir, f)).mtimeMs > SESSION_KEEP_MS) rmSync(join(dir, f), { force: true }) } catch { /* in use */ }
  }
}

/** With the lane free, a window that is mid-task gets it, and the agent's state becomes that window's. Without this the end of a
 *  round would leave the agent "down" and the daemon would start another round beside a working window. */
export function adoptWorkingWindow(agent: string, root?: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): LaneHolder | null {
  const dir = sessionDir(agent, root)
  if (laneHolder(agent, root, now, alive) || !existsSync(dir)) return null
  const s = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson<SessionStateFile>(join(dir, f)))
    .filter((x): x is SessionStateFile => !!x?.session_id && x.kind === 'window' && (x.state === 'working' || (x.state === 'waiting' && !!x.why?.startsWith('permission_prompt')))
      && now - new Date(x.ts).getTime() < STALE_MS && !(x.pid && !alive(x.pid)))
    .sort((a, b) => b.ts.localeCompare(a.ts))[0]
  if (!s) return null
  const r = claimLane(agent, { session: s.session_id!, kind: 'window', pid: s.pid }, { root, now })
  if (!r.ok) return null
  const { kind: _k, pid: _p, round_seen: _r, ...state } = s
  writeStateFile({ ...state, current_task: readState(agent, root)?.current_task ?? null }, root) // a task is the agent's, not a session's
  return r.holder
}

// ---------- what a round asks of the window ----------

/** Restarts the daemon once no round runs (daemon/restart.ts). */
export const RESTART_DAEMON = 'restart-daemon'
/** Does nothing: an ask to test the way to the phone and back with. */
export const APPROVAL_DRILL = 'approval-drill'
/** Why `action` may not be asked for, or null. One plain command: a push that adds commits, `gh`, or the daemon restart. */
export function badAction(action: string): string | null {
  if (action === APPROVAL_DRILL) return null
  if (action === RESTART_DAEMON) return null
  // needs Forces at the PC anyway: the Claude app must be reopened right after
  if (action === `${RESTART_DAEMON} -RotateLogins`) return 'a password rotation cannot be asked for: Forces runs scripts/restart-daemon.ps1 -RotateLogins himself'
  if (action.length > 300) return 'too long to be shown whole on a phone'
  if (!/^[\w ./:@=,#-]+$/.test(action)) return 'one plain command only: no quotes, pipes, redirects or chaining'
  if (/^gh auth( |$)/.test(action)) return 'gh auth handles logins and cannot be asked for'
  if (/^gh \S/.test(action)) return null
  if (!/^git push( |$)/.test(action)) return `only a git push, a gh command or ${RESTART_DAEMON} can be asked for`
  if (/ (-\w*[fd]\w*|--force\S*|--delete|--mirror|--prune|--no-verify|:\S+)( |$)/.test(action)) return 'a push that rewrites or deletes remote history, or skips the hooks, cannot be asked for'
  return null
}

export const readAsks = (agent: string, root?: string): Ask[] => readJson<Ask[]>(file(agent, 'asks.json', root)) ?? []
export const openAsks = (agent: string, root?: string): Ask[] => readAsks(agent, root).filter((a) => a.status === 'open')

export function addAsk(agent: string, ask: Pick<Ask, 'action' | 'cwd' | 'why' | 'from'>, root?: string): Ask {
  const bad = badAction(ask.action)
  if (bad) throw new Error(bad)
  return locked(agent, root, () => {
    const all = readAsks(agent, root)
    const same = all.find((a) => a.status === 'open' && a.action === ask.action && a.cwd === ask.cwd)
    const at = new Date().toISOString()
    if (same) {
      if (same.phone === 'wanted' || same.phone === 'offered') return same
      const again: Ask = { ...same, phone: 'wanted', phoneAt: at } // its last offer is over: asked again, sent again
      writeJson(file(agent, 'asks.json', root), all.map((a) => (a.id === same.id ? again : a)))
      return again
    }
    const made: Ask = { id: `ask-${randomUUID().slice(0, 6)}`, ...ask, at, status: 'open', phone: 'wanted', phoneAt: at }
    writeJson(file(agent, 'asks.json', root), [...all.filter((a) => a.status === 'open'), ...all.filter((a) => a.status !== 'open').slice(-20), made])
    return made
  })
}
export function openAsk(agent: string, id: string, root?: string): Ask {
  const a = readAsks(agent, root).find((x) => x.id === id)
  if (!a) throw new Error(`${agent} has no request ${id}`)
  if (a.status !== 'open') throw new Error(`${id} is already ${a.status}`)
  return a
}
/** Where the phone side of an open ask stands. */
export function setPhone(agent: string, id: string, phone: Ask['phone'], root?: string): void {
  locked(agent, root, () => writeJson(file(agent, 'asks.json', root), readAsks(agent, root).map((x) => (x.id === id && x.status === 'open' ? { ...x, phone, phoneAt: new Date().toISOString() } : x))))
}
/** A restart that was asked for before the running daemon started has happened. */
export const restartedSince = (a: Ask, startedAt: string | null | undefined): boolean => a.action === RESTART_DAEMON && !!startedAt && a.at < startedAt
/** Open asks that no person can answer: not on the phone, and not about to be. A daemon round has no window anyone can type in, so
 *  such an ask is a fault, not a wait (Forces, 26 Dec 2026). While a drill is on the phone the others rightly wait for it. */
export function unanswerable(agent: string, o: { root?: string; now?: number; startedAt?: string | null; graceMs?: number } = {}): Ask[] {
  const now = o.now ?? Date.now(), open = openAsks(agent, o.root).filter((a) => !restartedSince(a, o.startedAt))
  if (open.some((a) => a.action === APPROVAL_DRILL && a.phone === 'offered')) return []
  return open.filter((a) => a.phone === 'expired' || a.phone === 'spent' || (a.phone !== 'offered' && now - Date.parse(a.phoneAt ?? a.at) > (o.graceMs ?? 10 * 60_000)))
}
export function closeAsk(agent: string, id: string, status: 'done' | 'refused', result: string, root?: string): Ask {
  return locked(agent, root, () => {
    const a = openAsk(agent, id, root)
    const closed: Ask = { ...a, status, result }
    writeJson(file(agent, 'asks.json', root), readAsks(agent, root).map((x) => (x.id === id ? closed : x)))
    return closed
  })
}

// ---------- what a window is told ----------

/** Transcript text for a prompt line: one line, no addresses, no long tokens. */
export function safeLine(s: string, max = 160): string {
  return fieldValue(s.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[address]')
    .replace(/https?:\/\/\S+/g, (u) => (/^https?:\/\/[^/?#]*/.exec(u)?.[0] ?? '') + '/…')
    .replace(/\b[A-Za-z0-9_-]{20,}\b/g, (t) => (/\d/.test(t) && /[A-Za-z]/.test(t) ? `${t.slice(0, 4)}…` : t)), max)
}

/** The last thing the round in `log` said or started, or null. Reads only the end: a transcript is many megabytes. */
export function latestStep(log: string | null, tailBytes = 256 * 1024): string | null {
  if (!log) return null
  let text = ''
  try {
    const fd = openSync(log, 'r')
    try {
      const size = fstatSync(fd).size, buf = Buffer.alloc(Math.min(size, tailBytes))
      text = buf.subarray(0, readSync(fd, buf, 0, buf.length, size - buf.length)).toString('utf8')
    } finally { closeSync(fd) }
  } catch { return null }
  for (const l of text.split('\n').reverse()) {
    const o = parseLine(l.trim())
    if (o?.type !== 'assistant' || o.parent_tool_use_id || !Array.isArray(o.message?.content)) continue
    for (const b of [...o.message.content].reverse()) {
      if (b.type === 'text' && b.text?.trim()) return safeLine(shortNote(b.text, 30))
      if (b.type === 'tool_use') return safeLine(String(b.input?.description ?? (b.input?.file_path ? `${b.name} ${basename(String(b.input.file_path))}` : b.name)))
    }
  }
  return null
}

const minutes = (from: string, now: number): string => `${Math.max(0, Math.round((now - new Date(from).getTime()) / 60_000))} min`

export interface LaneNews {
  /** For the model. */
  context: string
  /** Shown to the person at the prompt. */
  person: string
}

/** What a window of `agent` is told at a prompt: the round at work, the one that has ended since, and what is asked of it. */
export function laneNews(agent: string, session: string | undefined, opts: { root?: string; logDir?: string; now?: number } = {}): LaneNews | null {
  const { root } = opts, now = opts.now ?? Date.now()
  const context: string[] = [], person: string[] = []
  const say = (c: string, p = c): void => { context.push(c); person.push(p) }
  const h = heldByOther(agent, session, root, now)
  const run = liveWakeRun(agent, root, now)
  if (h) {
    const step = h.kind === 'round' ? latestStep(run?.log ?? null) : null
    const task = readState(agent, root)?.current_task?.id
    const doing = `${tag(agent, h)} has held the lane for ${minutes(h.since, now)}${task ? `, on ${task}` : ''}${step ? `. Latest step: ${step}` : ''}`
    say(
      `Bion: ${doing}. This session does not hold the lane: do not edit ${agent}'s repos, poll its mail or send as ${agent} (Bion refuses the last two). ` +
      `The user decides: wait for it, or, only when they say so, take over with: bion lane take ${agent}`,
      `Bion: ${doing}.`,
    )
  }
  const log = session && !run ? newestLog(agent, opts.logDir ?? wakeLogDir()) : null
  if (session && log) {
    const id = basename(log, '.log'), seen = readSession(agent, session, root)?.round_seen
    if (seen !== id) {
      patchSession(agent, session, { round_seen: id }, root)
      // a window that has seen no round yet hears only of one that ended in the last day
      const result = now - statSync(log).mtimeMs < 24 * 60 * 60_000 ? readResult(log) : null
      if (result) say(`Bion: ${agent}'s last round ${result.is_error ? 'failed' : 'finished'} ${minutes(statSync(log).mtime.toISOString(), now)} ago: ${safeLine(String(result.result ?? 'no closing words'), 400)}`)
    }
  }
  for (const a of openAsks(agent, root)) {
    const what = `${a.from} asks this window for one thing, ${a.id}: ${a.action}${a.cwd ? ` in ${a.cwd}` : ''} (${a.why})`
    say(
      `Bion: ${what}. Show it to the user; do it only when they say so. It needs no lane. Do that one action and nothing else, then: ` +
      `bion lane done ${agent} ${a.id} --result "<what happened>" (or bion lane refuse ${agent} ${a.id} --result "<why>"); that mails the desk.`,
      `Bion: ${what}. Say yes or no.`,
    )
  }
  return context.length ? { context: context.join('\n'), person: person.join('\n') } : null
}
