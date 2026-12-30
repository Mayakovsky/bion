import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { stateDir } from '../core/agentState.js'
import { POLICY, mayWait } from '../comms/policy.js'
import { parse } from '../comms/protocol.js'
import { listBox } from '../mailbox/mailbox.js'
import type { NotifyFn } from './ntfy.js'

// Held notices (Desk directive c1fc3e6e, 24 Dec 2026). With the screen locked Windows refuses simulated keys, so the typed notify of a
// mail failed, was tried for a minute by its sender and then forgotten. Now every content mail to a Desk leaves one file here before
// anything is typed, and the file goes only when its line was typed:
//   - the sender types it at once (cli/mail.ts); if that fails the daemon tries again every tick, so it lands after the unlock;
//   - the phone push is marked here only when ntfy accepted it (push.ts: recordPush);
//   - a notice with neither after FAULT_AFTER_MS is a comms fault. The heartbeat checker says so (cli/checkHeartbeat.ts): it runs
//     without the daemon and without the database, the two things that may be what broke.
// The backstop (Desk directive d6901beb, 25 Dec 2026) starts from the mailbox, not from the sender: the same checker looks at every
// content packet that lies unread in a Desk's box after FAULT_AFTER_MS. One that no sender ever put on the record (it was cut off, its
// disk write failed, notifies were switched off) becomes a held notice there and then, and faults to the phone like any other.
// For a question or a block that is after SHORT_FAULT_MS: the short fuse in stall.ts goes by the held notice, so without one it was blind
// to a mail nobody had announced (Desk mail 84e194e6, 29 Dec 2026).

export const FAULT_AFTER_MS = 10 * 60_000
/** The short fuse (Forces, mail 5f62f178, 26 Dec 2026): another chat in front or text in the box means somebody is at the PC and can act now;
 *  and an agent that stands still on a question whose line cannot be typed costs the most, whatever the cause (notify/stall.ts). */
export const SHORT_FAULT_MS = 2 * 60_000
/** With one of these its sender stands still until a Desk acts. */
export const ASKS: ReadonlySet<string> = new Set(['question', 'blocked', 'need', 'ready', 'escalate'])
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
  /** File name of its packet in the Desk's box: what the backstop looks up. */
  packet?: string
  /** Someone is typing it until then (epoch ms); a sender that died leaves it to the daemon. */
  busyUntil?: number
  /** ntfy accepted a push about it. */
  pushed?: { at: string; status?: number; by: 'outbox' | 'fault' }
  /** When the comms fault was first logged. */
  faultAt?: string
  /** Typing keeps failing although the screen is open. `chat`: what the conversation pin said. `said`: the phone was told. */
  blocked?: { since: string; draft: boolean; chat?: string; said?: boolean }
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
  if (h.packet) record(h.packet, root) // after the file: a packet on record without a notice would be the silent case
}

/** Packets whose notice was put on the record, one file name a line; the first line says since when. */
const recordFile = (root?: string): string => join(stateDir(root), 'noticed-packets.log')
function record(packet: string, root?: string): void {
  mkdirSync(stateDir(root), { recursive: true })
  if (!existsSync(recordFile(root))) appendFileSync(recordFile(root), `since ${new Date().toISOString()}\n`, 'utf8')
  appendFileSync(recordFile(root), `${packet}\n`, 'utf8')
}

/** Unread packets that the Desk chat should have been told of (comms/policy.ts) and that nobody ever owed a notice for, made into held
 *  notices, whoever sent them. A read packet has reached its Desk. */
export function adoptUnnoticed(desks: readonly string[], opts: { root?: string; mailRoot?: string; now?: number } = {}): Held[] {
  const { root, mailRoot, now = Date.now() } = opts
  if (!existsSync(recordFile(root))) { // first run: older mail had other rules
    mkdirSync(stateDir(root), { recursive: true })
    appendFileSync(recordFile(root), `since ${new Date(now).toISOString()}\n`, 'utf8')
    return []
  }
  const [head = '', ...lines] = readFileSync(recordFile(root), 'utf8').split('\n')
  const since = Date.parse(head.replace('since ', '')) || 0
  const known = new Set(lines)
  const out: Held[] = []
  for (const to of desks) for (const path of listBox(to, 'unread', mailRoot)) {
    const packet = basename(path)
    if (known.has(packet)) continue
    try {
      const at = statSync(path).mtimeMs
      if (at < since || now - at <= SHORT_FAULT_MS) continue
      let after = FAULT_AFTER_MS
      let m: { intent: string; note?: string; fields: Record<string, string> }
      try {
        m = parse(readFileSync(path, 'utf8'))
        if (ASKS.has(m.intent)) after = SHORT_FAULT_MS
      } catch (err) {
        if (!existsSync(path)) continue // its Desk read it just now
        m = { intent: 'blocked', note: `a packet that cannot be read (${(err as Error).name})`, fields: {} }
      }
      if (now - at <= after) continue
      const by = m.fields['sent-by'] ?? 'a sender that gives no name'
      if (!(POLICY[m.intent]?.chat ?? mayWait(m.intent))) continue
      const id = basename(packet, '.md')
      const h: Held = { id, packet, from: by.split('/')[0]!, to, intent: m.intent, at: new Date(at).toISOString(), pushKey: `notify:packet-unnoticed:${id}`,
        line: `[${by}] packet ${id.slice(0, 8)} (${m.intent}): ${(m.note ?? m.intent).replace(/[\r\n"]+/g, ' ').trim()}` }
      hold(h, root)
      noticeLog(`packet ${id.slice(0, 8)} (${m.intent}, ${by} to ${to}) was never announced by its sender: now held`, root)
      out.push(h)
    } catch (err) {
      if (existsSync(path)) console.error(`backstop failed for packet ${packet} in ${to}'s box, trying again at the next check: ${(err as Error).message}`)
    }
  }
  return out
}

/** Held files nobody can read, older than the fault time: their mail would otherwise wait in silence. Each is renamed, so it is said once. */
function brokenNotices(root: string | undefined, now: number): string[] {
  if (!existsSync(dir(root))) return []
  return readdirSync(dir(root)).filter((f) => {
    if (!f.endsWith('.json')) return false
    try {
      if (now - statSync(join(dir(root), f)).mtimeMs <= FAULT_AFTER_MS) return false
      JSON.parse(readFileSync(join(dir(root), f), 'utf8'))
      return false
    } catch { return existsSync(join(dir(root), f)) }
  })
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

/** By the file alone: one that is being rewritten cannot always be read, and must not pass for a typed line. */
export const isHeld = (id: string, root?: string): boolean => existsSync(file(id, root))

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
  // HELD is a lock, a sign-in or sleep: it ends by itself. Anything else can last until somebody does something (faultBlocked).
  const waits = r.output.includes('LIVE-NOTIFY HELD'), draft = r.output.includes('prompt box has text')
  const chat = /LIVE-NOTIFY WRONG CHAT: (.*?), Desktop was NOT told/.exec(r.output)?.[1]
  for (const h of due) patchHeld(h.id, { busyUntil: undefined, blocked: waits ? undefined : { since: h.blocked?.since ?? new Date(now).toISOString(), draft, chat, said: h.blocked?.said } }, root)
  if (why !== lastWhy) noticeLog(`${due.length} held notice(s) still waiting, retried every tick: ${why}`, root) // said once per reason
  lastWhy = why
  return 0
}

/** The loud end: a notice that neither leg delivered in FAULT_AFTER_MS is pushed as a comms fault, at every check until ntfy takes it. */
export async function faultUndelivered(send: NotifyFn, root?: string, now = Date.now()): Promise<Held[]> {
  const lost = heldNotices(root).filter((h) => !h.pushed && now - new Date(h.at).getTime() > FAULT_AFTER_MS)
  const broken = brokenNotices(root, now)
  if (!lost.length && !broken.length) return []
  const ids = [...lost.map((h) => `${h.id.slice(0, 8)} (${h.intent}, ${h.from} to ${h.to})`), ...broken.map((f) => `${f.slice(0, 8)} (its notice file is broken)`)].join(', ')
  for (const h of lost) if (!h.faultAt) {
    noticeLog(`COMMS FAULT: neither the typed notify nor the phone push got through for mail ${h.id.slice(0, 8)}; still retrying both`, root)
    patchHeld(h.id, { faultAt: new Date(now).toISOString() }, root)
  }
  // ids only: a push leaves this machine
  const r = await send({ title: 'Bion COMMS FAULT', message: `Nobody was told about: ${ids}. The mail is in the box.`, priority: 5, tags: ['bion', 'warning'] })
  if (r.sent) {
    for (const h of lost) patchHeld(h.id, { pushed: { at: new Date(now).toISOString(), status: r.status, by: 'fault' } }, root)
    for (const f of broken) renameSync(join(dir(root), f), join(dir(root), `${f}.broken`))
    noticeLog(`[ntfy] "Bion COMMS FAULT" sent (${r.status}) for ${ids}`, root)
  } else if (!r.dryRun) throw new Error(`ntfy refused the comms fault (${r.status}), trying again at the next check`)
  return lost
}

/** Why lines cannot be typed, in words for the phone; '' when none of these is blocked. A lock is not a blockage: it ends by itself. */
export function blockedWhy(held: Held[]): string {
  const stuck = held.filter((h) => h.blocked), chat = stuck.find((h) => h.blocked!.chat)?.blocked!.chat
  if (!stuck.length) return ''
  if (chat) return `The Claude app shows another chat: ${chat}. Open it, or if it was renamed, put its new title in .bion/state/chat-title.txt.`
  if (stuck.some((h) => h.blocked!.draft)) return 'The chat box in the Claude app holds unsent text. Send it or clear it, and they are typed within a minute. Left unchanged for 30 minutes, it is sent along with them, marked as your unsent draft.'
  return 'The Claude app cannot be typed into: is it open, on a conversation?'
}

/** Lines that were pushed but cannot be typed although the screen is open: on 26 Dec 2026 two forgotten characters in the chat box kept every
 *  line out for an hour, and only the log knew. The box may hold a draft of Forces's, so it is never cleared; the phone says it, once
 *  until everything held is typed. After 30 minutes unchanged the draft goes out with the lines (scripts/draft-rule.ps1). */
export async function faultBlocked(send: NotifyFn, root?: string, now = Date.now()): Promise<Held[]> {
  const held = heldNotices(root).filter((h) => h.blocked)
  const late = held.filter((h) => now - Date.parse(h.blocked!.since) > (h.blocked!.chat || h.blocked!.draft ? SHORT_FAULT_MS : FAULT_AFTER_MS))
  if (!late.length || held.some((h) => h.blocked!.said)) return []
  const r = await send({ title: 'Bion COMMS FAULT', message: `${held.length} chat line(s) to the Desk cannot be typed. ${blockedWhy(late)} The mail itself is in the box.`, priority: 4, tags: ['bion', 'warning'] })
  if (!r.sent) {
    if (r.dryRun) return []
    throw new Error(`ntfy refused the comms fault (${r.status}), trying again at the next check`)
  }
  for (const h of held) patchHeld(h.id, { blocked: { ...h.blocked!, said: true } }, root)
  noticeLog(`COMMS FAULT: ${held.length} line(s) cannot be typed since ${late[0]!.blocked!.since}; the phone was told (${r.status})`, root)
  return held
}
