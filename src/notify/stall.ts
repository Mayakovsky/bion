import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { mailIds, readDeadline, waitsOnForces } from '../comms/forcesWait.js'
import { mayWait, needsReply } from '../comms/policy.js'
import { parse } from '../comms/protocol.js'
import { stateDir } from '../core/agentState.js'
import { deskFor } from '../core/hookPackets.js'
import { readAsks } from '../core/lane.js'
import { liveWakeRun } from '../core/wakeRecord.js'
import { listBox, type Box } from '../mailbox/mailbox.js'
import { ASKS, blockedWhy, delivered, heldNotices, hold, isHeld, noticeLog, patchHeld, SHORT_FAULT_MS, type Held } from './delivery.js'
import type { NotifyFn } from './ntfy.js'

// The loop-stall net (Desk mail 743a754a, 26 Dec 2026). One question a minute, asked by the heartbeat checker, so without the daemon and
// without the database: does something wait on a Desk that has not acted for 10 minutes? Then a line says who is stuck on whom.
// It does not ask who sent the mail or why the Desk is quiet: those questions are how each earlier net got its hole.
//
//   mail   a mail that waits (comms/policy.ts) lies unread in a Desk's box, whoever sent it; a question, need or block also after it was read
//   agent  an agent does not work, and the last such mail it sent, wherever that lies now, was a question or a block
//   round  the same, and that mail was a report: its round is over and nobody has taken it up
//
// "Acted" is a mail the Desk sent or a poll that consumed mail, after the waiting mail came. Both are read off the files: a packet keeps
// its write time when it is moved, and Windows stamps the move as its change time. A packet a poll threw out as forged (flagged/) was
// not read by the Desk, so for that one only a mail counts, as for every question, need or block: reading it is no answer. A file that cannot be read counts as a stall too.
//
// The ladder (Forces, mail 46a08b05, 29 Dec 2026): first a STALL line in the Desk chat, which wakes the Desk so it can clear the stall itself.
// Forces's phone is the last resort. It rings once, when that line cannot be typed (2 minutes, or at once if the mail's own line is stuck),
// or when the stall still stands 10 minutes after the line was typed. The line is a held notice (delivery.ts): the daemon types it, and its
// file is gone once that is done. A stall that ends first takes an untyped line along.
//
// An agent that stands still on a question or a block whose chat line is still not typed rings after 2 minutes, whatever keeps the line out
// (Forces, mail 5f62f178): nobody has seen the question, and the agent does nothing until somebody does.
//
// A need the Desk has relayed waits on Forces, not on the Desk (Desk mail c8726e45, 29 Dec 2026; the fields: comms/forcesWait.ts). The
// Desk's ack is a mail, so it ends the Desk's clock as any other does; faultForces then tells the phone once what waits on Forces, and rings
// again only before a deadline the ack gave. A stall that rings meanwhile says what waits on Forces too, so nobody goes after the wrong one.

export const STALL_MS = 10 * 60_000
const DESKS = ['desktop', 'desktop2', 'desktop3', 'desktop4'], KOVS = ['kov', 'kov2', 'kov3', 'kov4']

export interface Stall { key: string; desk: string | null; who: string; leg: 'mail' | 'agent' | 'round' | 'unreadable'; at: number; what: string; idle?: true }
interface Packet { id: string; box: Box; at: number; moved: number; intent: string; by: string; agent: string; fields: Record<string, string>; note: string }
/** `rung`: the phone was told. `chat`: the Desk was, or is about to be. `forces`: what the phone was told of the waits on Forces, `<wait>` for the line and `<wait>!` for the reminder. */
interface Memory { since: string; rung: string[]; forces?: string[]; chat?: Record<string, Told> }
/** The STALL line of a stall: its held notice, when it was made, and when it was first seen typed. */
interface Told { line: string; at: number; typed?: number }

const code = (err: unknown): string => (err as { code?: string }).code ?? (err as Error).name
const memoryFile = (root?: string): string => join(stateDir(root), 'stall.json')

export interface StallOptions { root?: string; mailRoot?: string; now?: number }

type Unreadable = (key: string, what: string, at: number, desk?: string | null) => void
const reader = (since: number, { mailRoot, now = Date.now() }: StallOptions, unreadable: Unreadable) => (of: string, box: Box): Packet[] => {
  let paths: string[]
  try { paths = listBox(of, box, mailRoot) } catch (err) { unreadable(`box:${of}/${box}`, `the ${box} box of ${of} cannot be read (${code(err)})`, 0, DESKS.includes(of) ? of : null); return [] }
  return paths.flatMap((path) => {
    const id = basename(path, '.md')
    let at = now
    try {
      const s = statSync(path)
      at = s.mtimeMs
      if (at < since && !(box === 'read' && s.ctimeMs >= since)) return []
      const m = parse(readFileSync(path, 'utf8')), by = m.fields['sent-by'] ?? ''
      return [{ id, box, at, moved: s.ctimeMs, intent: m.intent, by, agent: by.split('/')[0]!, fields: m.fields, note: m.note ?? '' }]
    } catch (err) {
      if (!existsSync(path)) return [] // moved just now
      return [{ id, box, at, moved: at, intent: `not readable: ${code(err)}`, by: '', agent: '', fields: {}, note: '' }]
    }
  })
}

/** Everything that waits, also what has not waited long enough yet. */
export function findStalls(since: number, o: StallOptions = {}): Stall[] {
  const { root, now = Date.now() } = o, out: Stall[] = []
  const unreadable: Unreadable = (key, what, at, desk = null) => { out.push({ key, desk, who: 'nobody can tell', leg: 'unreadable', at, what }) }
  const packets = reader(since, { ...o, now }, unreadable)
  for (const desk of DESKS) {
    const box = { unread: packets(desk, 'unread'), read: packets(desk, 'read'), flagged: packets(desk, 'flagged') }
    const polled = Math.max(0, ...box.read.map((p) => p.moved))
    const wrote = Math.max(0, ...KOVS.filter((k) => deskFor(k) === desk).flatMap((k) => (['unread', 'read', 'flagged'] as const).flatMap((b) => packets(k, b)))
      .filter((p) => !p.by || p.agent === desk).map((p) => p.at))
    const open = (p: Packet): boolean => p.at >= since && mayWait(p.intent) && !(wrote > p.at || (p.box !== 'flagged' && !needsReply(p.intent) && polled > p.at))
    const add = (p: Packet, leg: Stall['leg'], who: string): void => {
      if (!out.some((s) => s.key === p.id)) out.push({ key: p.id, desk, who, leg, at: p.at, what: `${/^\w[\w-]*$/.test(p.intent) ? p.intent : 'unreadable mail'} ${p.id.slice(0, 8)}${p.by.endsWith('/daemon') ? ', sent by the daemon' : ''}` })
    }
    for (const p of [...box.unread, ...box.read.filter((x) => needsReply(x.intent))]) if (open(p)) add(p, 'mail', p.agent || 'a sender that gives no name')
    for (const kov of KOVS.filter((k) => deskFor(k) === desk)) {
      const state = join(stateDir(root), `${kov}.json`)
      let working = !!liveWakeRun(kov, root, now)
      try { working ||= existsSync(state) && (JSON.parse(readFileSync(state, 'utf8')) as { state?: string }).state === 'working' } catch { /* said below */ }
      if (working) continue
      const last = [...box.unread, ...box.read, ...box.flagged].filter((p) => p.agent === kov && mayWait(p.intent)).sort((a, b) => b.at - a.at)[0]
      if (last && open(last)) {
        add(last, ASKS.has(last.intent) ? 'agent' : 'round', kov)
        if (ASKS.has(last.intent)) for (const s of out) if (s.key === last.id) s.idle = true
      }
    }
  }
  // what the other nets read: broken, it would say "nothing is waiting"
  let names: string[] = []
  try { names = readdirSync(stateDir(root)) } catch (err) { unreadable('state', `the state folder cannot be read (${code(err)})`, 0) }
  for (const f of names.filter((n) => /^(kov|desktop)\d?(\.asks|\.wake)?\.json$/.test(n))) {
    const path = join(stateDir(root), f)
    let at = now
    try { at = statSync(path).mtimeMs; JSON.parse(readFileSync(path, 'utf8')) } catch (err) { if (existsSync(path)) unreadable(`file:${f}@${Math.floor(at)}`, `${f} cannot be read (${code(err)})`, at) }
  }
  return out
}

function recall(now: number, root?: string): Memory {
  try {
    const m = JSON.parse(readFileSync(memoryFile(root), 'utf8')) as Memory
    if (!Number.isFinite(Date.parse(m.since)) || !Array.isArray(m.rung) || !Array.isArray(m.forces ?? []) || typeof (m.chat ?? {}) !== 'object') throw new Error('not a stall memory')
    return m
  } catch { return { since: new Date(now - 24 * 60 * 60_000).toISOString(), rung: [] } } // broken: better to ring twice than to forget
}

export interface ForcesWait { key: string; kov: string; desk: string; at: number; what: string; deadline: number | null; asWritten?: string }

/** What the Desks have relayed to Forces and nobody has reported over: ended by a later mail with the same `re`, from the Desk without
 *  `waits-on`, or from the Kov unless it asks again. The newest ack of a need counts. */
export function forcesWaits(since: number, o: StallOptions = {}): ForcesWait[] {
  const packets = reader(since, o, () => {}) // findStalls rings for what cannot be read
  return KOVS.flatMap((kov) => {
    const desk = deskFor(kov)
    const all = (of: string): Packet[] => (['unread', 'read'] as const).flatMap((b) => packets(of, b)).sort((a, b) => a.at - b.at)
    const fromKov = all(desk).filter((p) => p.agent === kov), fromDesk = all(kov).filter((p) => !p.by || p.agent === desk)
    const open = new Map<string, ForcesWait>()
    for (const p of [...fromKov, ...fromDesk].sort((a, b) => a.at - b.at)) {
      const ids = mailIds(p.fields.re)
      if (!fromDesk.includes(p) || !waitsOnForces(p.fields)) {
        if (fromDesk.includes(p) || (mayWait(p.intent) && !needsReply(p.intent))) for (const id of ids) open.delete(id)
        continue
      }
      const needs = fromKov.filter((n) => mayWait(n.intent) && ids.includes(n.id.slice(0, 8)))
      const deadline = readDeadline(p.fields.deadline, p.at)
      const add = (id: string, what: string): void => {
        open.set(id, { key: `${id}@${deadline === undefined ? 'unreadable' : deadline ?? 'none'}`, kov, desk, at: p.at, what, deadline: deadline ?? null, ...(deadline === undefined ? { asWritten: p.fields.deadline } : {}) })
      }
      for (const n of needs) add(n.id.slice(0, 8), `${n.intent} ${n.id.slice(0, 8)}: ${n.note || p.note}`)
      if (!needs.length) add(ids[0] ?? p.id.slice(0, 8), `see mail ${p.id.slice(0, 8)}: ${p.note}`) // an ack that names no mail we have: say what it says, never guess which
    }
    return [...open.values()]
  })
}

/** Text of a mail for the phone. It leaves this machine: no address, link or anything that looks like a key. */
const outside = (t: string): string => t.replace(/\b\w+:\/\/\S+/g, '(link)').replace(/\S+@\S+\.\S+/g, '(address)').replace(/[\w+/=-]{24,}/g, (k) => `${k.slice(0, 4)}...`).slice(0, 220)
const clock = (at: number): string => new Date(at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const REMIND_MS = 60 * 60_000
/** An hour before the deadline; with less than two hours to go at the ack, halfway. One that had passed by then gets none. */
const remindAt = (w: ForcesWait): number => (w.deadline === null || w.deadline <= w.at ? Infinity : w.deadline - Math.min(REMIND_MS, (w.deadline - w.at) / 2))

/** One phone line for each need relayed to Forces, and one ring as its deadline nears; no deadline, no ring. Runs after faultStalled, whose memory it shares. */
export async function faultForces(send: NotifyFn, o: StallOptions = {}): Promise<ForcesWait[]> {
  const now = o.now ?? Date.now()
  if (!existsSync(memoryFile(o.root))) return [] // faultStalled begins it
  const mem = recall(now, o.root)
  const all = forcesWaits(Date.parse(mem.since), { ...o, now }), known = mem.forces ?? []
  const told = known.filter((k) => all.some((w) => k === w.key || k === `${w.key}!`))
  const near = all.filter((w) => now >= remindAt(w) && !told.includes(`${w.key}!`)), fresh = all.filter((w) => !told.includes(w.key) && !near.includes(w))
  if (!near.length && !fresh.length) {
    if (told.length !== known.length) remember({ ...mem, forces: told }, o.root)
    return []
  }
  const until = (w: ForcesWait): string => {
    if (w.asWritten !== undefined) return `Deadline as the Desk wrote it: ${outside(w.asWritten)}. No reminder: that time cannot be read.`
    if (w.deadline === null) return 'No deadline.'
    const min = Math.round((w.deadline - now) / 60_000)
    return w.deadline <= now ? `The deadline has passed: ${clock(w.deadline)}.` : `Deadline ${clock(w.deadline)}${near.includes(w) ? `, in ${min} min` : ''}.`
  }
  const due = [...near, ...fresh], lines = due.map((w) => `${w.kov} waits on Forces: ${outside(w.what)} ${until(w)}`)
  remember({ ...mem, forces: [...told, ...due.map((w) => w.key), ...near.map((w) => `${w.key}!`)].filter((k, i, a) => a.indexOf(k) === i) }, o.root)
  try {
    const r = await send({ title: near.length ? 'Bion: waits on Forces, deadline near' : 'Bion: waits on Forces', message: `${lines.join('\n')}\nThe details are in the Desk chat.`, priority: near.length ? 5 : 3, tags: ['bion', near.length ? 'alarm_clock' : 'hourglass'] })
    if (!r.sent) {
      if (!r.dryRun) throw new Error(`ntfy refused the line about Forces (${r.status}), trying again at the next check`)
      remember(mem, o.root)
      return []
    }
  } catch (err) { remember(mem, o.root); throw err }
  noticeLog(`WAITS ON FORCES${near.length ? ' (deadline near)' : ''}: ${due.map((w) => `${w.kov} ${w.key.split('@')[0]}, ${until(w)}`).join(' ')} The phone was told.`, o.root)
  return due
}

function remember(m: Memory, root?: string): void {
  mkdirSync(stateDir(root), { recursive: true })
  const tmp = `${memoryFile(root)}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n', 'utf8')
  renameSync(tmp, memoryFile(root))
}

const openAsks = (kov: string, root?: string): string[] => {
  try { return readAsks(kov, root).filter((a) => a.status === 'open' && a.phone === 'offered').map((a) => a.id) } catch { return [] } // findStalls rings for a broken file
}

/** One look at everything that waits: a due stall gets its STALL line in the Desk chat, one the Desk did not end rings the phone, once.
 *  Whatever else waits goes along in the same message. `via` says which rung each returned stall has just reached. */
export async function faultStalled(send: NotifyFn, o: StallOptions = {}): Promise<Array<Stall & { via: 'chat' | 'phone' }>> {
  const now = o.now ?? Date.now()
  if (!existsSync(memoryFile(o.root))) { remember({ since: new Date(now).toISOString(), rung: [] }, o.root); return [] } // older mail had other rules
  const mem = recall(now, o.root), all = findStalls(Date.parse(mem.since), { ...o, now }), held = heldNotices(o.root)
  const own = (s: Stall): Held | undefined => held.find((h) => s.key === h.id || `${s.key}.md` === h.packet)

  // where each stall stands
  const chat: Record<string, Told> = {}
  for (const s of all) {
    const t = mem.chat?.[s.key]
    if (t) chat[s.key] = t.typed === undefined && !isHeld(t.line, o.root) ? { ...t, typed: now } : t
  }
  for (const t of Object.values(mem.chat ?? {})) if (!Object.values(chat).some((c) => c.line === t.line)) delivered(t.line, o.root) // ended before it was typed
  const base: Memory = { ...mem, chat, rung: mem.rung.filter((k) => all.some((s) => s.key === k)) }
  if (JSON.stringify([base.chat, base.rung]) !== JSON.stringify([mem.chat ?? {}, mem.rung])) remember(base, o.root)

  const fresh = all.filter((s) => !base.rung.includes(s.key) && !chat[s.key])
  const due = fresh.filter((s) => now - s.at > (s.idle && own(s) ? SHORT_FAULT_MS : STALL_MS))
  const stuck = due.some((s) => own(s)) // its own line cannot be typed, so another one cannot either
  const late = all.filter((s) => {
    const t = chat[s.key]
    return t && !base.rung.includes(s.key) && (t.typed === undefined ? now - t.at > SHORT_FAULT_MS : now - t.typed > STALL_MS)
  })
  if (!due.length && !late.length) return []

  const say = (list: Stall[]): string[] => {
    const groups = new Map<string, Stall[]>()
    for (const s of list) { const g = s.desk && s.leg !== 'unreadable' ? `${s.who} waits on ${s.desk}` : 'Not readable'; groups.set(g, [...(groups.get(g) ?? []), s]) }
    const lines = [...groups].map(([g, l]) => {
      l.sort((a, b) => a.at - b.at)
      return `${g}${l[0]!.leg === 'unreadable' ? '' : ` for ${Math.round((now - l[0]!.at) / 60_000)} min`}: ${l.slice(0, 5).map((s) => s.what).join('; ')}${l.length > 5 ? `; and ${l.length - 5} more` : ''}.`
    })
    // what waits on Forces, a relayed need or a tap on the phone, is no fault of the Desk's
    const agents = new Set(list.flatMap((s) => (s.desk ? KOVS.filter((k) => deskFor(k) === s.desk) : [])))
    const his = [...forcesWaits(Date.parse(mem.since), { ...o, now }).filter((w) => agents.has(w.kov)).map((w) => `${w.kov} for ${w.key.split('@')[0]}${w.deadline === null ? '' : `, deadline ${clock(w.deadline)}`}`),
      ...[...agents].flatMap((k) => openAsks(k, o.root).map((id) => `${k} for a YES or NO on ${id}`))]
    if (his.length) lines.push(`On Forces, not on the Desk: ${his.join('; ')}.`)
    return lines
  }

  const out: Array<Stall & { via: 'chat' | 'phone' }> = []
  if (due.length && !stuck) {
    const id = `stall-${now}`, lines = say(fresh), waits = fresh.some((s) => s.leg !== 'unreadable')
    const line = `[bion/stall-net] STALL: ${lines.join(' ')} ${waits ? 'Poll and answer by mail now. A need that already lies with Forces: answer it with waits-on=forces and re=<its id>.' : 'Look at it now.'} Forces's phone rings if this still stands in ${STALL_MS / 60_000} min.`
    const next: Memory = { ...base, chat: { ...chat, ...Object.fromEntries(fresh.map((s) => [s.key, { line: id, at: now }])) } }
    remember(next, o.root) // first: a line with no memory would be made anew every minute
    try {
      hold({ id, from: 'bion', to: fresh.find((s) => s.desk)?.desk ?? 'desktop', intent: 'stall', line: line.replace(/[\r\n"]+/g, ' '), at: new Date(now).toISOString(), pushKey: `notify:${id}` }, o.root)
    } catch (err) { remember(base, o.root); throw err }
    noticeLog(`STALLED: ${lines.join(' ')} The Desk chat is told first.`, o.root)
    Object.assign(base, next)
    out.push(...fresh.map((s) => ({ ...s, via: 'chat' as const })))
  }

  const ring = [...late, ...(stuck ? fresh : [])]
  if (!ring.length) return out
  const lines = say(ring), told = ring.flatMap((s) => chat[s.key] ?? [])
  const owed = held.filter((h) => ring.some((s) => own(s)?.id === h.id) || told.some((t) => t.line === h.id)), why = blockedWhy(owed)
  if (owed.length) lines.push(`The chat line cannot be typed. ${why}`.trim())
  const typed = Math.min(...told.flatMap((t) => t.typed ?? []))
  if (Number.isFinite(typed)) lines.push(`The Desk was told in its chat ${Math.round((now - typed) / 60_000)} min ago and has not cleared it.`)
  remember({ ...base, rung: [...base.rung, ...ring.map((s) => s.key)] }, o.root) // first: a memory that cannot be written must not ring every minute
  try {
    // ids only: a push leaves this machine
    const r = await send({ title: 'Bion STALLED', message: `${lines.join('\n')}\n${ring.some((s) => s.leg !== 'unreadable') ? 'Wake the Desk: open its chat and say "poll".' : 'The Desk must look at it.'}`, priority: 5, tags: ['bion', 'warning'] })
    if (!r.sent) {
      if (!r.dryRun) throw new Error(`ntfy refused the stall fault (${r.status}), trying again at the next check`)
      remember(base, o.root)
      return out
    }
    // one ring for one mail, and for one blockage
    for (const h of owed) patchHeld(h.id, { pushed: h.pushed ?? { at: new Date(now).toISOString(), status: r.status, by: 'fault' }, ...(h.blocked ? { blocked: { ...h.blocked, said: true } } : {}) }, o.root)
  } catch (err) { remember(base, o.root); throw err }
  noticeLog(`STALLED: ${lines.join(' ')} The phone was told.`, o.root)
  return [...out, ...ring.map((s) => ({ ...s, via: 'phone' as const }))]
}
