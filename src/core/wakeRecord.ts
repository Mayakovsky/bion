import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { stateDir } from './agentState.js'

// Comms autonomy (Forces, 21 Dec 2026): what the daemon must remember about an agent's wakes across its own restarts,
// one small file per agent (.bion/state/<agent>.wake.json):
//   run   the wake running now. A restarted daemon, and an interactive session of the same agent, both read it.
//   hold  the work a wake looked at and could not do. No further wakes until there is other work (kills the 3-an-hour-forever burn).
//   fail  a wake that broke (usage limit, sign-in, crash, timeout): retried on a widening delay.

export type WakeProfile = 'narrow' | 'full'

export interface WakeRun {
  pid: number
  startedAt: string
  maxRunMs: number
  profile: WakeProfile
  sessionId: string | null
  log: string | null
  /** The work pending at launch: compared at the end to see whether the wake changed anything. */
  ids: string[]
  task: string | null
}
export interface WakeHold {
  ids: string[]
  task: string | null
  at: string
  /** `desk`: the agent was stopped (daemon/stop.ts). Only new mail ends that one; no task and no FAULT does. */
  by: 'session' | 'daemon' | 'desk'
  /** The profile of the wake that left the work (daemon holds; absent before 21 Dec 2026, when they were narrow). */
  profile?: WakeProfile
  why: string
}
export interface WakeFail {
  count: number
  until: string
  why: string
}
/**
 * A task a round parked on purpose (Desktop, 21 Dec 2026, msg 13e8bdfe): it triggers no wake and no FAULT until its unblock
 * event, a time (`until`), or mail that was not in the box when it was parked. The task stays open in the database.
 */
export interface TaskPark {
  until: string | null
  why: string
  at: string
  /** Unread mail at park time: it does not unpark (a deferred packet is not news). */
  ids: string[]
}
/** A round ended by a stop packet, while the daemon is still dealing with it. */
export interface RoundCut {
  mail: string
  at: string
  task: string | null
  session: string | null
  log: string | null
  startedAt: string
  /** How many processes were in its tree. */
  ended: number
}
export interface WakeRecord {
  run?: WakeRun
  hold?: WakeHold
  fail?: WakeFail
  parked?: Record<string, TaskPark>
  cut?: RoundCut
  /** Tasks a stop put back in the queue: the next poll claims them again. */
  requeued?: string[]
}

const path = (agent: string, root?: string): string => join(stateDir(root), `${agent}.wake.json`)

export function readWakeRecord(agent: string, root?: string): WakeRecord {
  const p = path(agent, root)
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as WakeRecord
  } catch {
    return {}
  }
}

/** Merge `patch` into the record; a key set to undefined is removed. */
export function patchWakeRecord(agent: string, patch: Partial<WakeRecord>, root?: string): WakeRecord {
  const next = { ...readWakeRecord(agent, root), ...patch }
  const p = path(agent, root)
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  try {
    renameSync(tmp, p)
  } catch {
    writeFileSync(p, JSON.stringify(next, null, 2) + '\n', 'utf8') // a reader had it open (Windows)
    rmSync(tmp, { force: true })
  }
  return next
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The wake running for `agent` now, or null. A run older than its own time limit is dead whatever its pid says (Windows reuses pids). */
export function liveWakeRun(agent: string, root?: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): WakeRun | null {
  const run = readWakeRecord(agent, root).run
  if (!run) return null
  if (now - new Date(run.startedAt).getTime() > run.maxRunMs + 10 * 60_000) return null
  return alive(run.pid) ? run : null
}

/** Park `task`: no wake or FAULT for it until `until` (if given) or new mail. */
export function parkTask(agent: string, task: string, p: { until: Date | null; why: string; ids: string[] }, root?: string, now = Date.now()): TaskPark {
  const park: TaskPark = { until: p.until ? p.until.toISOString() : null, why: p.why, at: new Date(now).toISOString(), ids: [...p.ids].sort() }
  patchWakeRecord(agent, { parked: { ...(readWakeRecord(agent, root).parked ?? {}), [task]: park } }, root)
  return park
}

export function unparkTask(agent: string, task: string, root?: string): boolean {
  const parked = { ...(readWakeRecord(agent, root).parked ?? {}) }
  if (!(task in parked)) return false
  delete parked[task]
  patchWakeRecord(agent, { parked: Object.keys(parked).length ? parked : undefined }, root)
  return true
}

/** Why a park has ended, or null while it stands. */
export function parkEnded(p: TaskPark, unread: string[], now = Date.now()): string | null {
  if (p.until && now >= new Date(p.until).getTime()) return `its time came (${p.until})`
  const fresh = unread.find((id) => !p.ids.includes(id))
  return fresh ? `new mail (${fresh.slice(0, 8)})` : null
}

/**
 * The parks still standing. Ended ones are dropped from the record, and so are parks on tasks no longer open
 * (`open` given): a closed task needs no park.
 */
export function standingParks(agent: string, unread: string[], root?: string, now = Date.now(), open?: string[]): Set<string> {
  const rec = readWakeRecord(agent, root)
  const parked = rec.parked
  if (!parked) return new Set()
  const keep: Record<string, TaskPark> = {}
  let woke = false // a park whose event came: a hold on that task (a wake that left it as it was) must not swallow the event
  for (const [task, p] of Object.entries(parked)) {
    if (open && !open.includes(task)) continue
    if (parkEnded(p, unread, now)) { if (rec.hold?.task === task) woke = true; continue }
    keep[task] = p
  }
  if (Object.keys(keep).length !== Object.keys(parked).length) {
    patchWakeRecord(agent, { parked: Object.keys(keep).length ? keep : undefined, ...(woke ? { hold: undefined } : {}) }, root)
  }
  return new Set(Object.keys(keep))
}

/** `HH:MM` (local, the next one to come), or any date string Date parses. */
export function parseUntil(s: string, now = Date.now()): Date {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim())
  if (m) {
    const d = new Date(now)
    d.setHours(Number(m[1]), Number(m[2]), 0, 0)
    if (d.getTime() <= now) d.setDate(d.getDate() + 1)
    return d
  }
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) throw new Error(`--until: "${s}" is neither HH:MM nor a date`)
  return d
}

/** The agent was stopped by its Desk and no mail has come since. */
export const isStopped = (hold: WakeHold | undefined, ids: string[]): boolean => hold?.by === 'desk' && ids.every((id) => hold.ids.includes(id))

/** True when everything pending now was already pending when the hold was set. New mail, or another task, ends it. */
export function isHeld(hold: WakeHold | undefined, ids: string[], task: string | null): boolean {
  return !!hold && ids.every((id) => hold.ids.includes(id)) && (!task || task === hold.task)
}
