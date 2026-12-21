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
  by: 'session' | 'daemon'
  /** The profile of the wake that left the work (daemon holds; absent before 21 Dec 2026, when they were narrow). */
  profile?: WakeProfile
  why: string
}
export interface WakeFail {
  count: number
  until: string
  why: string
}
export interface WakeRecord {
  run?: WakeRun
  hold?: WakeHold
  fail?: WakeFail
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

function pidAlive(pid: number): boolean {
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

/** True when everything pending now was already pending when the hold was set. New mail, or another task, ends it. */
export function isHeld(hold: WakeHold | undefined, ids: string[], task: string | null): boolean {
  return !!hold && ids.every((id) => hold.ids.includes(id)) && (!task || task === hold.task)
}

/** What an interactive session is told while a full wake holds its lane (Part E rule: the interactive session yields; the person decides). */
export function wakeLaneNotice(agent: string, root?: string): string | null {
  const run = liveWakeRun(agent, root)
  if (!run || run.profile !== 'full') return null
  return (
    `Bion: a daemon-launched ${agent} session (pid ${run.pid}, since ${run.startedAt}) is working this lane now and holds it. ` +
    `Do not edit its repos, poll its mail or send as ${agent}. Tell the user; they choose: wait for it, or stop it with: taskkill /PID ${run.pid} /T /F`
  )
}
