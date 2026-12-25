import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '../core/agentState.js'
import type { NotifyFn } from './ntfy.js'

// Held notices (Desk directive c1fc3e6e, 24 Dec 2026). With the screen locked Windows refuses simulated keys, so the typed notify of a
// mail failed, was tried for a minute by its sender and then forgotten. Now every content mail to a Desk leaves one file here before
// anything is typed, and the file goes only when its line was typed:
//   - the sender types it at once (cli/mail.ts); if that fails the daemon tries again every tick, so it lands after the unlock;
//   - the phone push is marked here only when ntfy accepted it (push.ts: recordPush);
//   - a notice with neither after FAULT_AFTER_MS is a comms fault. The heartbeat checker says so (cli/checkHeartbeat.ts): it runs
//     without the daemon and without the database, the two things that may be what broke.

export const FAULT_AFTER_MS = 10 * 60_000
/** Typing a line that was pushed long ago helps nobody. */
export const DROP_AFTER_MS = 3 * 24 * 60 * 60_000

export interface Held {
  id: string
  from: string
  to: string
  intent: string
  line: string
  /** ISO time of the mail. */
  at: string
  /** Outbox key of its phone push. */
  pushKey: string
  /** Someone is typing it until then (epoch ms); a sender that died leaves it to the daemon. */
  busyUntil?: number
  /** ntfy accepted a push about it. */
  pushed?: { at: string; status?: number; by: 'outbox' | 'fault' }
  /** When the comms fault was first logged. */
  faultAt?: string
}

const dir = (root?: string): string => join(stateDir(root), 'held-notices')
const file = (id: string, root?: string): string => join(dir(root), `${id}.json`)

export function noticeLog(line: string, root?: string): void {
  try {
    mkdirSync(stateDir(root), { recursive: true })
    appendFileSync(join(stateDir(root), 'live-notify.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* logging never breaks a notify */
  }
}

function write(h: Held, root?: string): void {
  mkdirSync(dir(root), { recursive: true })
  const tmp = `${file(h.id, root)}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(h, null, 2) + '\n', 'utf8')
  renameSync(tmp, file(h.id, root))
}

export function hold(h: Held, root?: string): void {
  write(h, root)
}

export function heldNotices(root?: string): Held[] {
  if (!existsSync(dir(root))) return []
  const out: Held[] = []
  for (const f of readdirSync(dir(root))) {
    if (!f.endsWith('.json')) continue
    try { out.push(JSON.parse(readFileSync(join(dir(root), f), 'utf8')) as Held) } catch { /* gone or half written: the next look has it */ }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

export function patchHeld(id: string, patch: Partial<Held>, root?: string): void {
  try { write({ ...(JSON.parse(readFileSync(file(id, root), 'utf8')) as Held), ...patch }, root) } catch { /* already delivered */ }
}

/** The line was typed: nothing is owed any more. */
export function delivered(id: string, root?: string): void {
  rmSync(file(id, root), { force: true })
}

export function markPushed(pushKey: string, status: number | undefined, root?: string): void {
  for (const h of heldNotices(root)) if (h.pushKey === pushKey) patchHeld(h.id, { pushed: { at: new Date().toISOString(), status, by: 'outbox' } }, root)
}

/** One typed line for all that is waiting: a night's worth must not become ten messages in the chat. */
export function heldLine(held: Held[]): string {
  const since = (h: Held): string => new Date(h.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (held.length === 1) return `${held[0]!.line} (held since ${since(held[0]!)})`
  return `${held.length} notices held since ${since(held[0]!)}: ${held.map((h) => h.line).join(' | ')}`
}

export type TypeLine = (text: string) => Promise<{ ok: boolean; output: string }>

let lastWhy = ''
/** One retry of everything held, as the daemon's tick makes it. Returns how many notices were delivered. */
export async function redeliver(type: TypeLine, root?: string, now = Date.now()): Promise<number> {
  const due: Held[] = []
  for (const h of heldNotices(root)) {
    if ((h.busyUntil ?? 0) > now) continue
    if (h.pushed && now - new Date(h.at).getTime() > DROP_AFTER_MS) {
      noticeLog(`held notice dropped after 3 days, it was pushed at ${h.pushed.at}: ${h.line}`, root)
      delivered(h.id, root)
    } else due.push(h)
  }
  if (!due.length) return 0
  for (const h of due) patchHeld(h.id, { busyUntil: now + 2 * 60_000 }, root)
  const r = await type(heldLine(due)).catch((err) => ({ ok: false, output: (err as Error).message }))
  const why = r.output.trim().split(/\r?\n/)[0] ?? ''
  if (r.ok) {
    for (const h of due) delivered(h.id, root)
    noticeLog(`held notices typed (${due.map((h) => h.id.slice(0, 8)).join(', ')}): ${why}`, root)
    lastWhy = ''
    return due.length
  }
  for (const h of due) patchHeld(h.id, { busyUntil: undefined }, root)
  if (why !== lastWhy) noticeLog(`${due.length} held notice(s) still waiting, retried every tick: ${why}`, root) // said once per reason
  lastWhy = why
  return 0
}

/** The loud end: a notice that neither leg delivered in FAULT_AFTER_MS is pushed as a comms fault, at every check until ntfy takes it. */
export async function faultUndelivered(send: NotifyFn, root?: string, now = Date.now()): Promise<Held[]> {
  const lost = heldNotices(root).filter((h) => !h.pushed && now - new Date(h.at).getTime() > FAULT_AFTER_MS)
  if (!lost.length) return []
  const ids = lost.map((h) => `${h.id.slice(0, 8)} (${h.intent}, ${h.from} to ${h.to})`).join(', ')
  for (const h of lost) if (!h.faultAt) {
    noticeLog(`COMMS FAULT: neither the typed notify nor the phone push got through for mail ${h.id.slice(0, 8)}; still retrying both`, root)
    patchHeld(h.id, { faultAt: new Date(now).toISOString() }, root)
  }
  // ids only: a push leaves this machine
  const r = await send({ title: 'Bion COMMS FAULT', message: `Nobody was told about: ${ids}. The mail is in the box.`, priority: 5, tags: ['bion', 'warning'] })
  if (r.sent) {
    for (const h of lost) patchHeld(h.id, { pushed: { at: new Date(now).toISOString(), status: r.status, by: 'fault' } }, root)
    noticeLog(`[ntfy] "Bion COMMS FAULT" sent (${r.status}) for ${ids}`, root)
  } else if (!r.dryRun) throw new Error(`ntfy refused the comms fault (${r.status}), trying again at the next check`)
  return lost
}
