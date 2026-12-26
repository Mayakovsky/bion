import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connect } from 'node:net'
import { parse as parseEnv } from 'dotenv'
import { repoPath } from '../paths.js'
import { noticeLog } from './delivery.js'
import type { NotifyFn } from './ntfy.js'

// The ntfy mirror (Desk directive R18 part C, 26 Dec 2026): what the phone sees, on disk, for the Desk to read.
//   .bion/ntfy/<label>/<YYYY-MM-DD>.jsonl   one message a line; the day is UTC
//   .bion/ntfy/status.json                  how each stream is doing; the heartbeat checker reads it (checkMirror)
// A folder carries the topic's LABEL. The topic's name is as good as a password, so it stays in .env.local, and nothing here writes it
// to a file, a log or an error. Topics: BION_NTFY_URL (label `bion`) and one line for each further one:
//   BION_NTFY_TOPIC_<NAME>=https://<server>/<topic>     and, if the server wants it, BION_NTFY_TOKEN_<NAME>=<token>
// The daemon runs it (runMirror) and looks at that file every minute, so a new line needs no restart.
// Each round for a topic: poll for what was missed, then hold the stream. While the stream will not stay up, the rounds go on, at most
// a minute apart: that is the poll fallback.

export interface Topic { label: string; url: string; token?: string }
export interface Entry {
  /** When ntfy took it (ISO, UTC). */
  time: string
  id: string | null
  title: string | null
  priority: number
  tags: string[]
  body: string | null
  /** live: from the stream; backfill: fetched from what the server still held; reconstructed: from this machine's own records. */
  source: 'live' | 'backfill' | 'reconstructed'
  /** When it was written here. */
  received: string
  attachment?: string
  note?: string
}

export const mirrorDir = (): string => repoPath('.bion', 'ntfy')

export function mirrorTopics(vars: Record<string, string | undefined>): { topics: Topic[]; bad: string[] } {
  const topics: Topic[] = [], bad: string[] = []
  const add = (label: string, url: string, token?: string): void => {
    let ok = false
    try { const u = new URL(url); ok = /^https?:$/.test(u.protocol) && /^\/[\w-]+\/?$/.test(u.pathname) } catch { /* not a URL */ }
    const clean = url.replace(/\/+$/, '')
    if (!ok || topics.some((t) => t.label === label)) bad.push(label)
    else if (!topics.some((t) => t.url === clean)) topics.push({ label, url: clean, ...(token ? { token } : {}) })
  }
  if (vars.BION_NTFY_URL) add('bion', vars.BION_NTFY_URL, vars.BION_NTFY_TOKEN)
  for (const [k, v] of Object.entries(vars)) {
    const name = /^BION_NTFY_TOPIC_([A-Za-z0-9_]+)$/.exec(k)?.[1]
    if (name && v) add(name.toLowerCase().replace(/_/g, '-'), v, vars[`BION_NTFY_TOKEN_${name}`])
  }
  return { topics, bad }
}

export interface NtfyMessage { id: string; time: number; event: string; title?: string; message?: string; priority?: number; tags?: string[]; attachment?: { name?: string } }

const dayFile = (dir: string, label: string, time: string): string => join(dir, label, `${time.slice(0, 10)}.jsonl`)

export function readEntries(dir: string, label: string): Entry[] {
  const at = join(dir, label)
  if (!existsSync(at)) return []
  return readdirSync(at).filter((f) => f.endsWith('.jsonl')).sort().flatMap((f) => readFileSync(join(at, f), 'utf8').split('\n').flatMap((l) => {
    try { return l.trim() ? [JSON.parse(l) as Entry] : [] } catch { return [] } // a line cut off by a crash
  }))
}

/** Where a followed topic's messages go: the mirror's folder, or the approvals (daemon/approvals.ts). */
export interface Sink {
  /** Takes a message; false for one it had already. */
  add(m: NtfyMessage, source: 'live' | 'backfill'): boolean
  /** Where to resume (ntfy's `since`). */
  since(): string
  /** The same for the first look after a start. */
  first(): string
}

/** One topic's folder. Every message is written once, whichever way it came. */
export class TopicStore implements Sink {
  private readonly ids = new Set<string>()
  /** Unix time of the newest message ntfy gave us. */
  private newest = 0
  constructor(private readonly dir: string, private readonly topic: Topic) {
    for (const e of readEntries(dir, topic.label)) if (e.id) this.seen(e.id, Date.parse(e.time) / 1000)
  }
  private seen(id: string, time: number): void { this.ids.add(id); this.newest = Math.max(this.newest, time) }
  /** Where to resume; a minute of overlap costs nothing. */
  since(): string { return this.newest ? String(Math.floor(this.newest) - 60) : 'all' }
  /** At a start: all the server holds. */
  first(): string { return 'all' }
  /** The topic's name never lands in the tree, also when a message quotes it. */
  private hide(s: string): string {
    const name = this.topic.url.split('/').at(-1)!
    return s.split(this.topic.url).join('<topic>').split(name).join('<topic>')
  }
  add(m: NtfyMessage, source: Entry['source']): boolean {
    if (m.event !== 'message' || !m.id || this.ids.has(m.id)) return false
    const time = new Date(m.time * 1000).toISOString()
    const e: Entry = {
      time, id: m.id, title: m.title == null ? null : this.hide(m.title), priority: m.priority ?? 3, tags: m.tags ?? [], body: this.hide(m.message ?? ''),
      source, received: new Date().toISOString(), ...(m.attachment?.name ? { attachment: this.hide(m.attachment.name) } : {}),
    }
    mkdirSync(join(this.dir, this.topic.label), { recursive: true })
    appendFileSync(dayFile(this.dir, this.topic.label, time), JSON.stringify(e) + '\n', 'utf8')
    this.seen(m.id, m.time)
    return true
  }
}

// ---- status ----

export interface TopicStatus { /** First watched. */ added: string; /** Last sign of life of the stream; ntfy sends one at least every minute or so. */ streamAt?: string; /** Last good poll. */ pollAt?: string; messageAt?: string; error?: string }
export interface MirrorStatus { pid: number; at: string; topics: Record<string, TopicStatus>; bad?: string[] }

function readJson<T>(path: string): T | null { try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return null } }
function writeJson(path: string, v: unknown): void {
  try {
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', 'utf8')
    renameSync(tmp, path)
  } catch { /* a reader has it open: the next write is a minute away at most */ }
}
export const readStatus = (dir = mirrorDir()): MirrorStatus | null => readJson<MirrorStatus>(join(dir, 'status.json'))

// ---- following ----

type Fetch = typeof fetch
export interface FollowTimes { /** A stream silent for this long is dead. ntfy.sh sends a keepalive every 45 s. */ idleMs: number; /** The longest pause between two rounds. */ maxPauseMs: number; firstPauseMs: number; rereadMs: number }
export const TIMES: FollowTimes = { idleMs: 150_000, maxPauseMs: 60_000, firstPauseMs: 1_000, rereadMs: 60_000 }

class Answer extends Error {}
/** Never the message of a network error: it can carry the address. */
const reason = (err: unknown): string => {
  if (err instanceof Answer) return err.message
  const e = err as { name?: string; cause?: { code?: string } }
  return e?.cause?.code ?? e?.name ?? 'Error'
}

/** One request; `line` gets each message, `life` runs at every sign of life. Ends when the server ends it, throws when it goes silent. */
async function read(t: Topic, query: string, o: { fetchImpl: Fetch; idleMs: number; signal: AbortSignal; line: (m: NtfyMessage) => void; life?: () => void }): Promise<void> {
  const idle = new AbortController()
  let timer = setTimeout(() => idle.abort(), o.idleMs)
  try {
    const res = await o.fetchImpl(`${t.url}/json?${query}`, { headers: t.token ? { Authorization: `Bearer ${t.token}` } : {}, signal: AbortSignal.any([idle.signal, o.signal]) })
    if (!res.ok || !res.body) { await res.body?.cancel().catch(() => {}); throw new Answer(`ntfy answered ${res.status}`) }
    const text = new TextDecoder()
    let rest = ''
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer)
      timer = setTimeout(() => idle.abort(), o.idleMs)
      const lines = (rest + text.decode(chunk, { stream: true })).split('\n')
      rest = lines.pop()!
      for (const l of lines) {
        if (!l.trim()) continue
        let m: NtfyMessage
        try { m = JSON.parse(l) as NtfyMessage } catch { continue }
        o.line(m)
      }
      o.life?.()
    }
  } catch (err) {
    if (idle.signal.aborted && !o.signal.aborted) throw new Answer(`silent for ${Math.round(o.idleMs / 1000)} s`)
    throw err
  } finally { clearTimeout(timer) }
}

export const poll = async (t: Topic, store: Sink, signal: AbortSignal, fetchImpl: Fetch = fetch, since = store.since()): Promise<number> => {
  let n = 0
  await read(t, `poll=1&since=${since}`, { fetchImpl, idleMs: 30_000, signal, line: (m) => { if (store.add(m, 'backfill')) n++ } })
  return n
}

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((done) => {
  if (signal.aborted) return done()
  const end = (): void => { clearTimeout(timer); signal.removeEventListener('abort', end); done() }
  const timer = setTimeout(end, ms)
  signal.addEventListener('abort', end)
})

export async function follow(t: Topic, store: Sink, o: { signal: AbortSignal; fetchImpl: Fetch; times: FollowTimes; status: (p: Partial<TopicStatus>) => void }): Promise<void> {
  const { fetchImpl, signal, times } = o
  const now = (): string => new Date().toISOString()
  let first = true, wait = times.firstPauseMs, said = ''
  const failed = (what: string, err: unknown): void => {
    if (signal.aborted) return
    const why = `${what}: ${reason(err)}`
    o.status({ error: why })
    if (why !== said) console.error(`[mirror] ${t.label}: ${why}; retrying (said once per reason)`)
    said = why
  }
  while (!signal.aborted) {
    try {
      const n = await poll(t, store, signal, fetchImpl, first ? store.first() : undefined)
      first = false
      o.status({ pollAt: now(), ...(n ? { messageAt: now() } : {}) })
    } catch (err) { failed('poll', err) }
    const began = Date.now()
    try {
      await read(t, `since=${store.since()}`, {
        fetchImpl, idleMs: times.idleMs, signal,
        line: (m) => { if (store.add(m, 'live')) o.status({ messageAt: now() }) },
        life: () => { if (said) console.log(`[mirror] ${t.label}: stream is up again`); said = ''; o.status({ streamAt: now(), error: undefined }) },
      })
      failed('stream', new Answer('closed by the server'))
    } catch (err) { failed('stream', err) }
    wait = Date.now() - began > times.maxPauseMs ? times.firstPauseMs : Math.min(times.maxPauseMs, wait * 2)
    await pause(wait, signal)
  }
}

export interface MirrorOptions { signal: AbortSignal; dir?: string; fetchImpl?: Fetch; times?: FollowTimes; /** The settings, read again every minute. */ vars?: () => Record<string, string | undefined> }

/** Follow every configured topic until `signal`. Never throws. */
export async function runMirror(o: MirrorOptions): Promise<void> {
  const dir = o.dir ?? mirrorDir(), times = o.times ?? TIMES, fetchImpl = o.fetchImpl ?? fetch
  const vars = o.vars ?? (() => ({ ...parseEnv(readFileSync(repoPath('.env.local'))) }))
  const running = new Map<string, { topic: Topic; stop: AbortController }>()
  const old = readStatus(dir)?.topics ?? {}
  const status: MirrorStatus = { pid: process.pid, at: '', topics: {} }
  const save = (): void => { status.at = new Date().toISOString(); writeJson(join(dir, 'status.json'), status) }
  let saidBad = ''
  while (!o.signal.aborted) {
    try {
      mkdirSync(dir, { recursive: true })
      const { topics, bad } = mirrorTopics(vars())
      if (bad.join() !== saidBad) { saidBad = bad.join(); if (bad.length) console.error(`[mirror] not a usable topic line, or its label is taken: ${bad.join(', ')}`) }
      status.bad = bad.length ? bad : undefined
      const same = (a: Topic, b?: Topic): boolean => a.url === b?.url && a.token === b?.token
      for (const [label, r] of running) if (!same(r.topic, topics.find((t) => t.label === label))) { r.stop.abort(); running.delete(label); delete status.topics[label] }
      for (const t of topics) {
        if (running.has(t.label)) continue
        const stop = new AbortController()
        running.set(t.label, { topic: t, stop })
        status.topics[t.label] = old[t.label] ?? { added: new Date().toISOString() } // a restart must not make a long-dead stream look new
        console.log(`[mirror] following ${t.label}`)
        void follow(t, new TopicStore(dir, t), { fetchImpl, times, signal: AbortSignal.any([o.signal, stop.signal]), status: (p) => { if (!stop.signal.aborted) { Object.assign(status.topics[t.label]!, p); save() } } })
          .catch((err) => { console.error(`[mirror] ${t.label} stopped (${reason(err)}), starting it again`); if (running.get(t.label)?.stop === stop) running.delete(t.label) })
      }
      save()
    } catch (err) { console.error(`[mirror] ${reason(err)}; trying again`) }
    await pause(times.rereadMs, o.signal)
  }
}

// ---- the watch on it: called by the heartbeat checker, every minute ----

export const MIRROR_DEAD_MS = 10 * 60_000
const CHECK_GAP_MS = 3 * 60_000
interface Watch { checkedAt: string; /** The network has answered at every check since. */ netSince?: string; faulted: Record<string, string> }

/** Can this machine reach the internet at all? Asks two public resolvers, not ntfy: a dead ntfy server is a fault, not a dead network. */
export async function networkUp(): Promise<boolean> {
  const one = (host: string): Promise<boolean> => new Promise((done) => {
    const s = connect({ host, port: 443, timeout: 4_000 })
    const end = (ok: boolean) => (): void => { s.destroy(); done(ok) }
    s.on('connect', end(true)).on('error', end(false)).on('timeout', end(false))
  })
  return (await Promise.all(['1.1.1.1', '8.8.8.8'].map(one))).some(Boolean)
}

/** Raise a COMMS FAULT, once per outage, for each topic whose stream has shown no life for 10 minutes with the network up. Time in which the
 *  network was down, or the machine asleep, does not count. A dead daemon has its own page. Returns the labels it faulted now. */
export async function checkMirror(o: { send: NotifyFn; daemonAlive: boolean; dir?: string; stateRoot?: string; now?: number; netUp?: () => Promise<boolean> }): Promise<string[]> {
  const dir = o.dir ?? mirrorDir(), now = o.now ?? Date.now(), path = join(dir, 'watch.json')
  const status = readStatus(dir)
  if (!status) return [] // no mirror has run here yet
  const was = readJson<Watch>(path)
  const next: Watch = { checkedAt: new Date(now).toISOString(), faulted: { ...was?.faulted } }
  const last = (t: TopicStatus): number => Date.parse(t.streamAt ?? t.added)
  const topics = Object.entries(status.topics)
  const quiet = topics.filter(([, t]) => now - last(t) > CHECK_GAP_MS)
  if (o.daemonAlive && (quiet.length < topics.length || (await (o.netUp ?? networkUp)()))) {
    const unbroken = was?.netSince && now - Date.parse(was.checkedAt) <= CHECK_GAP_MS
    next.netSince = unbroken ? was.netSince : new Date(now).toISOString()
  }
  for (const l of Object.keys(next.faulted)) if (!quiet.some(([q]) => q === l)) {
    delete next.faulted[l]
    noticeLog(`ntfy mirror: the stream of ${l} is back`, o.stateRoot)
  }
  const dead = next.netSince ? quiet.filter(([l, t]) => !next.faulted[l] && now - Math.max(last(t), Date.parse(next.netSince!)) >= MIRROR_DEAD_MS) : []
  writeJson(path, next) // before the push: one that is refused must not lose the count
  if (!dead.length) return []
  const lines = dead.map(([l, t]) => `${l} (silent for ${Math.round((now - last(t)) / 60_000)} min; ${t.pollAt && now - Date.parse(t.pollAt) < CHECK_GAP_MS ? 'polling still works' : 'polling fails too'})`)
  const r = await o.send({ title: 'Bion COMMS FAULT', message: `The Desk's copy of the phone messages has lost its live stream: ${lines.join(', ')}. What the phone gets does not depend on it.`, priority: 5, tags: ['bion', 'warning'] })
  if (!r.sent && !r.dryRun) throw new Error(`ntfy refused the comms fault (${r.status}), trying again at the next check`)
  for (const [l] of dead) next.faulted[l] = next.checkedAt
  writeJson(path, next)
  noticeLog(`COMMS FAULT: the ntfy mirror has no live stream for ${lines.join(', ')}`, o.stateRoot)
  return dead.map(([l]) => l)
}

// ---- history from this machine's own records ----

export interface SentPush { title: string; message: string | null; priority: number; tags: string[]; at: string }

/** The pushes live-notify.log says ntfy took. It holds no message texts. */
export interface Logged { at: string; title: string; priority: number; tags: string[]; note: string }
export function pushesInLog(log: string): Logged[] {
  return log.split(/\r?\n/).flatMap((l) => {
    const m = /^(\S+Z) \[ntfy\] "(.*)" prio=(\d) tags=(\S*) sent(?: \((\d+)\))?$/.exec(l)
    if (m) return [{ at: m[1]!, title: m[2]!, priority: Number(m[3]), tags: m[4]!.split(',').filter(Boolean), note: m[5] ? `push log: ntfy answered ${m[5]}` : 'push log: sent' }]
    const f = /^(\S+Z) \[ntfy\] "(Bion COMMS FAULT)" sent \((\d+)\) for (.*)$/.exec(l)
    return f ? [{ at: f[1]!, title: f[2]!, priority: 5, tags: ['bion', 'warning'], note: `push log: ntfy answered ${f[3]}; it was about ${f[4]}` }] : []
  })
}

/** The heartbeat checker sends its own pages, past the outbox and the push log; its log has one line per page and then the time. */
export function pagesInCheckLog(log: string): Logged[] {
  const TITLES: Record<string, string> = { 'alerted-stale': 'Bion daemon DOWN', 'alerted-recovered': 'Bion daemon recovered', 'alerted-stuck': 'Bion daemon STUCK', 'alerted-stuck-recovered': 'Bion daemon ticks resumed', 'alerted-restarts-failing': 'Bion daemon: restarts keep failing' }
  const out: Logged[] = []
  let page: string | undefined
  for (const l of log.split(/\r?\n/)) {
    page = TITLES[/^\[check-heartbeat\] (alerted-\S+)/.exec(l)?.[1] ?? ''] ?? page
    const at = /^(\d{4}-\S+)\s+exit=/.exec(l)?.[1]
    if (!at) continue
    const calm = /recovered|resumed/.test(page ?? '')
    if (page) out.push({ at: new Date(at).toISOString(), title: page, priority: calm ? 3 : 5, tags: ['bion', 'daemon', ...(calm ? ['white_check_mark'] : ['warning'])], note: "heartbeat checker's log, which does not hold ntfy's answer" })
    page = undefined
  }
  return out
}

/** Rebuild the messages of before the mirror from the logs, with their texts from the outbox, and add what only the outbox knows.
 *  Marked `reconstructed`. One that the folder already holds (same title within 2 minutes) is left out, so it can run again. */
export function reconstruct(topic: Topic, log: Logged[], outbox: SentPush[], from: string, dir = mirrorDir()): number {
  const NEAR = 2 * 60_000, near = (a: string, b: string, ms = NEAR): boolean => Math.abs(Date.parse(a) - Date.parse(b)) <= ms
  const left = outbox.filter((p) => p.at >= from), made: Entry[] = [], received = new Date().toISOString()
  const make = (p: Omit<SentPush, 'message'>, body: string | null, note: string): void => { made.push({ time: p.at, id: null, title: p.title, priority: p.priority, tags: p.tags, body, source: 'reconstructed', received, note }) }
  for (const l of log) {
    if (l.at < from) continue
    const hits = left.filter((p) => p.title === l.title && near(p.at, l.at, 5_000)).sort((a, b) => Math.abs(Date.parse(a.at) - Date.parse(l.at)) - Math.abs(Date.parse(b.at) - Date.parse(l.at)))
    if (hits[0]) left.splice(left.indexOf(hits[0]), 1)
    make(l, hits[0]?.message ?? null, hits[0] ? `${l.note}; text from the outbox` : `${l.note}; its text was not kept`)
  }
  for (const p of left) make(p, p.message, 'outbox only: handed to ntfy, whose answer was not logged')
  const held = readEntries(dir, topic.label)
  const fresh = made.filter((e) => !held.some((h) => h.title === e.title && near(h.time, e.time, h.source === 'reconstructed' ? 0 : NEAR)))
  const days = new Set(fresh.map((e) => e.time.slice(0, 10)))
  mkdirSync(join(dir, topic.label), { recursive: true })
  for (const day of days) {
    const file = join(dir, topic.label, `${day}.jsonl`)
    const all = [...held, ...fresh].filter((e) => e.time.startsWith(day)).sort((a, b) => a.time.localeCompare(b.time))
    writeFileSync(`${file}.tmp`, all.map((e) => JSON.stringify(e) + '\n').join(''), 'utf8')
    renameSync(`${file}.tmp`, file)
  }
  return fresh.length
}
