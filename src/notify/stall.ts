import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { mayWait, needsReply } from '../comms/policy.js'
import { parse } from '../comms/protocol.js'
import { stateDir } from '../core/agentState.js'
import { deskFor } from '../core/hookPackets.js'
import { liveWakeRun } from '../core/wakeRecord.js'
import { listBox, type Box } from '../mailbox/mailbox.js'
import { blockedWhy, heldNotices, noticeLog, patchHeld, SHORT_FAULT_MS, type Held } from './delivery.js'
import type { NotifyFn } from './ntfy.js'

// The loop-stall net (Desk mail 743a754a, 26 Dec 2026). One question a minute, asked by the heartbeat checker, so without the daemon and
// without the database: does something wait on a Desk that has not acted for 10 minutes? Then Forces's phone says who is stuck on whom.
// It does not ask who sent the mail or why the Desk is quiet: those questions are how each earlier net got its hole.
//
//   mail   a mail that waits (comms/policy.ts) lies unread in a Desk's box, whoever sent it; a question, need or block also after it was read
//   agent  an agent does not work, and the last such mail it sent, wherever that lies now, was a question or a block
//   round  the same, and that mail was a report: its round is over and nobody has taken it up
//
// "Acted" is a mail the Desk sent or a poll that consumed mail, after the waiting mail came. Both are read off the files: a packet keeps
// its write time when it is moved, and Windows stamps the move as its change time. A packet a poll threw out as forged (flagged/) was
// not read by the Desk, so for that one only a mail counts, as for every question, need or block: reading it is no answer. A file that cannot be read rings too. Each stall rings once.
//
// An agent that stands still on a question or a block whose chat line is still not typed rings after 2 minutes, whatever keeps the line out
// (Forces, mail 5f62f178): nobody has seen the question, and the agent does nothing until somebody does.

export const STALL_MS = 10 * 60_000
const DESKS = ['desktop', 'desktop2', 'desktop3', 'desktop4'], KOVS = ['kov', 'kov2', 'kov3', 'kov4']
const ASKS = new Set(['question', 'blocked', 'need', 'ready', 'escalate'])

export interface Stall { key: string; desk: string | null; who: string; leg: 'mail' | 'agent' | 'round' | 'unreadable'; at: number; what: string; idle?: true }
interface Packet { id: string; box: Box; at: number; moved: number; intent: string; by: string; agent: string }
interface Memory { since: string; rung: string[] }

const code = (err: unknown): string => (err as { code?: string }).code ?? (err as Error).name
const memoryFile = (root?: string): string => join(stateDir(root), 'stall.json')

export interface StallOptions { root?: string; mailRoot?: string; now?: number }

/** Everything that waits, also what has not waited long enough yet. */
export function findStalls(since: number, o: StallOptions = {}): Stall[] {
  const { root, mailRoot, now = Date.now() } = o, out: Stall[] = []
  const unreadable = (key: string, what: string, at: number, desk: string | null = null): void => { out.push({ key, desk, who: 'nobody can tell', leg: 'unreadable', at, what }) }
  const packets = (of: string, box: Box): Packet[] => {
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
        return [{ id, box, at, moved: s.ctimeMs, intent: m.intent, by, agent: by.split('/')[0]! }]
      } catch (err) {
        if (!existsSync(path)) return [] // moved just now
        return [{ id, box, at, moved: at, intent: `not readable: ${code(err)}`, by: '', agent: '' }]
      }
    })
  }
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

function remember(m: Memory, root?: string): void {
  mkdirSync(stateDir(root), { recursive: true })
  const tmp = `${memoryFile(root)}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n', 'utf8')
  renameSync(tmp, memoryFile(root))
}

/** Rings for every stall that is due and has not rung; whatever else waits goes along in the same message. */
export async function faultStalled(send: NotifyFn, o: StallOptions = {}): Promise<Stall[]> {
  const now = o.now ?? Date.now(), first = !existsSync(memoryFile(o.root))
  let mem: Memory = { since: new Date(now).toISOString(), rung: [] } // older mail had other rules
  if (first) { remember(mem, o.root); return [] }
  try {
    const m = JSON.parse(readFileSync(memoryFile(o.root), 'utf8')) as Memory
    if (!Number.isFinite(Date.parse(m.since)) || !Array.isArray(m.rung)) throw new Error('not a stall memory')
    mem = m
  } catch { mem.since = new Date(now - 24 * 60 * 60_000).toISOString() } // broken: better to ring twice than to forget
  const all = findStalls(Date.parse(mem.since), { ...o, now }), fresh = all.filter((s) => !mem.rung.includes(s.key))
  const held = heldNotices(o.root), lineOf = (s: Stall): Held | undefined => held.find((h) => s.key === h.id || `${s.key}.md` === h.packet)
  if (!fresh.some((s) => now - s.at > (s.idle && lineOf(s) ? SHORT_FAULT_MS : STALL_MS))) return []
  const rung = [...mem.rung.filter((k) => all.some((s) => s.key === k)), ...fresh.map((s) => s.key)]
  const groups = new Map<string, Stall[]>()
  for (const s of fresh) { const g = s.desk && s.leg !== 'unreadable' ? `${s.who} waits on ${s.desk}` : 'Not readable'; groups.set(g, [...(groups.get(g) ?? []), s]) }
  const lines = [...groups].map(([g, list]) => {
    list.sort((a, b) => a.at - b.at)
    return `${g}${list[0]!.leg === 'unreadable' ? '' : ` for ${Math.round((now - list[0]!.at) / 60_000)} min`}: ${list.slice(0, 5).map((s) => s.what).join('; ')}${list.length > 5 ? `; and ${list.length - 5} more` : ''}.`
  })
  const owed = fresh.flatMap((s) => lineOf(s) ?? []), why = blockedWhy(owed)
  if (why) lines.push(`The chat line cannot be typed. ${why}`)
  remember({ ...mem, rung }, o.root) // first: a memory that cannot be written must not ring every minute
  try {
    // ids only: a push leaves this machine
    const r = await send({ title: 'Bion STALLED', message: `${lines.join('\n')}\n${fresh.some((s) => s.leg !== 'unreadable') ? 'The Desk has not answered since. Wake it: open its chat and say "poll".' : 'The Desk must look at it.'}`, priority: 5, tags: ['bion', 'warning'] })
    if (!r.sent) {
      if (!r.dryRun) throw new Error(`ntfy refused the stall fault (${r.status}), trying again at the next check`)
      remember(mem, o.root)
      return []
    }
    // one ring for one mail, and for one blockage
    for (const h of owed) patchHeld(h.id, { pushed: h.pushed ?? { at: new Date(now).toISOString(), status: r.status, by: 'fault' }, ...(h.blocked ? { blocked: { ...h.blocked, said: true } } : {}) }, o.root)
  } catch (err) { remember(mem, o.root); throw err }
  noticeLog(`STALLED: ${lines.join(' ')} The phone was told.`, o.root)
  return fresh
}
