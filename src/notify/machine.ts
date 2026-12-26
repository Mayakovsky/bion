import { mkdirSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '../core/agentState.js'
import { noticeLog } from './delivery.js'
import type { NotifyFn, NotifyInput } from './ntfy.js'

// What every other net stands on (Desk directive R25, 26 Dec 2026): that the checker runs, and that files can be written.
//   The checker watches the daemon; here the daemon watches the checker. Both dead at once is a dead machine: no program on it can say so.

export const CHECKER_LATE_MS = 5 * 60_000
/** The same streak as the checker's own pages. */
const STREAK = 2
export const DISK_MIN = 500 * 1024 * 1024
/** Free again only well above the limit, or a disk at the edge would ring over and over. */
const DISK_OK = 700 * 1024 * 1024

const at = (name: string, root?: string): string => join(stateDir(root), name)
const isSet = (name: string, root?: string): boolean => { try { statSync(at(name, root)); return true } catch { return false } }
const set = (name: string, text: string, root?: string): void => { mkdirSync(stateDir(root), { recursive: true }); writeFileSync(at(name, root), text + '\n', 'utf8') }

/** The checker's last word in each run, after all its nets. */
export const stampChecker = (root?: string, now = Date.now()): void => set('checker-ran.txt', new Date(now).toISOString(), root)
export function checkerRan(root?: string): number {
  try { return Date.parse(readFileSync(at('checker-ran.txt', root), 'utf8').trim()) || 0 } catch { return 0 }
}

async function page(send: NotifyFn, input: NotifyInput): Promise<boolean> {
  const r = await send(input)
  if (!r.sent && !r.dryRun) throw new Error(`ntfy refused "${input.title}" (${r.status}), trying again`)
  return r.sent
}

/** What the daemon remembers between two looks. */
export interface CheckerWatch { look?: number; from?: number; late?: number }

/** One look at the checker, every tick. Rings once when it has not run for 5 minutes in which the daemon itself was awake: after a sleep
 *  or a start both begin anew, and the checker gets its time. */
export async function watchChecker(w: CheckerWatch, send: NotifyFn, o: { root?: string; now?: number } = {}): Promise<'ok' | 'late' | 'rang' | 'back'> {
  const now = o.now ?? Date.now()
  if (w.look === undefined || now - w.look > CHECKER_LATE_MS || now < w.look) { w.from = now; w.late = 0 }
  w.look = now
  const ran = checkerRan(o.root), alerted = isSet('checker-late.txt', o.root)
  if (now - Math.max(ran > now + 60_000 ? 0 : ran, w.from!) <= CHECKER_LATE_MS) { // a stamp from the future proves nothing
    w.late = 0
    if (!alerted || now - ran > CHECKER_LATE_MS) return 'ok'
    await page(send, { title: 'Bion checker runs again', message: 'The heartbeat checker runs again.', priority: 3, tags: ['bion', 'white_check_mark'] })
    rmSync(at('checker-late.txt', o.root), { force: true })
    return 'back'
  }
  w.late = (w.late ?? 0) + 1
  if (alerted || w.late < STREAK) return 'late'
  await page(send, { title: 'Bion checker DOWN', message: `The heartbeat checker has not finished a run since ${ran ? new Date(ran).toLocaleString('en-GB') : 'it was installed'}. The daemon runs, but nothing would notice if it stopped, or if a mail got stuck. Look at the task BionHeartbeatCheck.`, priority: 5, tags: ['bion', 'warning'] })
  set('checker-late.txt', new Date(now).toISOString(), o.root)
  noticeLog('CHECKER DOWN: no finished run for 5 minutes; the phone was told', o.root)
  return 'rang'
}

/** Under 500 MB free where the state lies, every net above fails with the next file. Rings once. */
export async function guardDisk(send: NotifyFn, o: { root?: string; now?: number; free?: number } = {}): Promise<boolean> {
  const { root, now = Date.now() } = o
  let free = o.free
  if (free === undefined) { const s = statfsSync(stateDir(root)); free = s.bavail * s.bsize }
  const alerted = isSet('disk-low.txt', root)
  if (free >= DISK_OK && alerted) rmSync(at('disk-low.txt', root), { force: true })
  if (free >= DISK_MIN || alerted) return false
  let kept = true
  try { set('disk-low.txt', new Date(now).toISOString(), root) } catch { kept = false } // too full even for that: once an hour then, not every minute
  if (!kept && new Date(now).getMinutes() !== 0) return false
  try {
    const sent = await page(send, { title: 'Bion: disk almost full', message: `${Math.floor(free / 1024 / 1024)} MB free on the disk Bion keeps its state on. Below that, mail and alarms stop. Free some space.`, priority: 5, tags: ['bion', 'warning'] })
    if (!sent) rmSync(at('disk-low.txt', root), { force: true })
    return sent
  } catch (err) { rmSync(at('disk-low.txt', root), { force: true }); throw err }
}
