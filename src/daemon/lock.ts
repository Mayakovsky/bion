import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readHeartbeat } from './heartbeat.js'
import { repoPath } from '../paths.js'

// Single-instance lock — first-wins, machine-local pidfile. A second launch NEVER
// kills the incumbent: it declines and exits. A stale pidfile (dead pid) is reclaimed so a crash
// can't block every future start. This is a correctness (one heartbeat writer) + cost (no
// double-dispatch under autonomy) guarantee. It guards ONE machine only — cross-host coordination
// against a shared DB is a DB advisory lock, out of scope here (a tracked open question).

export function pidfilePath(path?: string): string {
  return path ?? repoPath('.bion', 'daemon', 'daemon.pid')
}

/** Robust-on-Windows liveness: process-exists via signal 0 (EPERM = exists but not ours = alive). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A live pid is not proof: Windows reuses pids, so after a reboot the old pidfile can name a stranger. The daemon beats every 15 s;
 *  a heartbeat file (next to the pidfile) older than this means the holder is not a running daemon. */
export const LOCK_HEARTBEAT_MAX_MS = 5 * 60_000
function heartbeatStale(pidfile: string, now = Date.now()): boolean {
  const hb = readHeartbeat(join(dirname(pidfile), 'heartbeat.json'))
  return !!hb && now - new Date(hb.ts).getTime() > LOCK_HEARTBEAT_MAX_MS
}

export interface LockResult {
  acquired: boolean
  /** Set when declined: the live pid that holds the lock. */
  incumbent?: number
  /** Set when a stale pidfile was reclaimed. */
  reclaimed?: boolean
}

/**
 * Try to acquire the machine-local lock. First-wins: if the pidfile holds a LIVE pid, decline
 * (leaving it untouched). If it's stale or missing, write our pid and proceed.
 */
export function acquireLock(
  path: string = pidfilePath(),
  aliveCheck: (pid: number) => boolean = pidAlive,
  selfPid: number = process.pid,
): LockResult {
  if (existsSync(path)) {
    const held = Number(readFileSync(path, 'utf8').trim().split(/\s+/)[0])
    if (Number.isInteger(held) && held !== selfPid && aliveCheck(held) && !heartbeatStale(path)) {
      return { acquired: false, incumbent: held } // incumbent is sacrosanct — do not touch
    }
    // stale (dead) or already ours → reclaim
    writeOwn(path, selfPid)
    return { acquired: true, reclaimed: held !== selfPid }
  }
  writeOwn(path, selfPid)
  return { acquired: true }
}

/** Release the lock on clean shutdown — but ONLY if it is still ours (never delete an incumbent's). */
export function releaseLock(path: string = pidfilePath(), selfPid: number = process.pid): void {
  try {
    if (!existsSync(path)) return
    const held = Number(readFileSync(path, 'utf8').trim().split(/\s+/)[0])
    if (held === selfPid) rmSync(path)
  } catch {
    /* best-effort */
  }
}

function writeOwn(path: string, selfPid: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, String(selfPid), 'utf8')
}
