import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMirror, mirrorTopics, pagesInCheckLog, pushesInLog, readEntries, readStatus, reconstruct, runMirror, type MirrorStatus, type Topic } from '../src/notify/mirror.js'

// A stand-in for ntfy: it keeps messages, answers polls and holds streams.
const SECRET = 'topic-nobody-may-see-4711'
interface Msg { id: string; time: number; event: string; title?: string; message?: string; priority?: number; tags?: string[] }
class FakeNtfy {
  kept: Msg[] = []
  streams = new Set<ServerResponse>()
  streamOk = true
  polls = 0
  auth: (string | undefined)[] = []
  server: Server = createServer((q, s) => {
    const u = new URL(q.url!, 'http://x'), since = u.searchParams.get('since')!
    this.auth.push(q.headers.authorization)
    const lines = this.kept.filter((m) => since === 'all' || m.time >= Number(since)).map((m) => JSON.stringify(m) + '\n').join('')
    if (u.searchParams.has('poll')) { this.polls++; return void s.end(lines) }
    if (!this.streamOk) return void s.writeHead(503).end()
    s.write(JSON.stringify({ id: 'o', time: 1, event: 'open' }) + '\n' + lines)
    this.streams.add(s)
    s.on('close', () => this.streams.delete(s))
  })
  publish(m: Partial<Msg>, live = true): void {
    const full = { id: `m${this.kept.length}`, time: Math.floor(Date.now() / 1000), event: 'message', message: 'hello', ...m }
    this.kept.push(full)
    if (live) for (const s of this.streams) s.write(JSON.stringify(full) + '\n')
  }
  drop(): void { for (const s of this.streams) s.destroy() }
}
const until = async (ok: () => boolean, ms = 8_000): Promise<void> => {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error('never happened'); await new Promise((r) => setTimeout(r, 10)) }
}

let dir = '', ntfy: FakeNtfy, stop: AbortController, said: string[], url = '', done: Promise<void> | undefined
const times = { idleMs: 400, maxPauseMs: 60, firstPauseMs: 10, rereadMs: 40 }
let vars: Record<string, string> = {}
const start = (): void => { stop = new AbortController(); done = runMirror({ signal: stop.signal, dir, times, vars: () => vars }) }
const bodies = (label = 'bion'): (string | null)[] => readEntries(dir, label).map((e) => e.body)
const tree = (at = dir): string => readdirSync(at, { withFileTypes: true }).map((f) => f.name + (f.isDirectory() ? tree(join(at, f.name)) : readFileSync(join(at, f.name), 'utf8'))).join('\n')
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bion-ntfy-')); said = []; done = undefined; stop = new AbortController()
  for (const m of ['log', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a) => { said.push(a.join(' ')) })
  ntfy = new FakeNtfy()
  await new Promise<void>((r) => ntfy.server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(ntfy.server.address() as AddressInfo).port}/${SECRET}`
  vars = { BION_NTFY_URL: url }
})
afterEach(async () => { stop.abort(); await done; ntfy.drop(); ntfy.server.close(); vi.restoreAllMocks() })

describe('topics', () => {
  it('takes the phone topic and one line for each other one, and names what it cannot use', () => {
    const r = mirrorTopics({ BION_NTFY_URL: 'https://ntfy.sh/a', BION_NTFY_TOPIC_GREY_BOX: 'https://n.example/b/', BION_NTFY_TOKEN_GREY_BOX: 'tk', BION_NTFY_TOPIC_BAD: 'not a url', BION_NTFY_TOPIC_BION: 'https://ntfy.sh/c', BION_NTFY_TOPIC_TWICE: 'https://ntfy.sh/a', BION_NTFY_TOPIC_EMPTY: '' })
    expect(r).toEqual({ topics: [{ label: 'bion', url: 'https://ntfy.sh/a' }, { label: 'grey-box', url: 'https://n.example/b', token: 'tk' }], bad: ['bad', 'bion'] })
  })
})

describe('the mirror', () => {
  it('fetches what the server still holds, then writes each message as it arrives, once, with all its parts', async () => {
    ntfy.publish({ message: 'earlier', title: 'T', priority: 5, tags: ['bion', 'warning'], time: Date.parse('2026-12-24T23:59:59Z') / 1000 })
    start()
    await until(() => ntfy.streams.size === 1 && bodies().length === 1)
    ntfy.publish({ message: 'live one' })
    await until(() => bodies().length === 2)
    const [a, b] = readEntries(dir, 'bion')
    expect(a).toMatchObject({ time: '2026-12-24T23:59:59.000Z', title: 'T', priority: 5, tags: ['bion', 'warning'], body: 'earlier', source: 'backfill' })
    expect(b).toMatchObject({ title: null, priority: 3, tags: [], body: 'live one', source: 'live' })
    expect(existsSync(join(dir, 'bion', '2026-12-24.jsonl'))).toBe(true)
    expect(readStatus(dir)!.topics.bion!.streamAt).toBeTruthy()
  })
  it('a dropped stream comes back and nothing is lost or doubled, also over a restart', async () => {
    start()
    await until(() => ntfy.streams.size === 1)
    ntfy.publish({ message: 'one' })
    await until(() => bodies().length === 1)
    ntfy.publish({ message: 'while down' }, false)
    ntfy.drop()
    await until(() => bodies().length === 2 && ntfy.streams.size === 1)
    stop.abort(); await done
    ntfy.publish({ message: 'while off' }, false)
    start()
    await until(() => bodies().length === 3)
    expect(bodies()).toEqual(['one', 'while down', 'while off'])
  })
  it('polls while the stream is refused, and drops a stream that has gone silent', async () => {
    ntfy.streamOk = false
    start()
    await until(() => ntfy.polls > 2)
    ntfy.publish({ message: 'by poll' })
    await until(() => bodies().length === 1)
    expect(readStatus(dir)!.topics.bion).toMatchObject({ error: 'stream: ntfy answered 503' })
    expect(readStatus(dir)!.topics.bion!.streamAt).toBeUndefined()
    expect(said.filter((s) => s.includes('503'))).toHaveLength(1)
    ntfy.streamOk = true
    await until(() => ntfy.streams.size === 1)
    await until(() => said.some((s) => s.includes('silent for')))
  })
  it('picks up a new line without a restart, sends its token, and stops when the line goes', async () => {
    start()
    await until(() => ntfy.streams.size === 1)
    vars = { ...vars, BION_NTFY_TOPIC_GREY: `${url}-2`, BION_NTFY_TOKEN_GREY: 'tk' }
    ntfy.publish({ message: 'both' })
    await until(() => bodies('grey').length === 1)
    expect(ntfy.auth).toContain('Bearer tk')
    vars = { BION_NTFY_URL: url }
    await until(() => !readStatus(dir)!.topics.grey)
  })
  it('never writes the topic, its address or a token anywhere', async () => {
    vars.BION_NTFY_TOKEN = 'tk_private'
    start()
    await until(() => ntfy.streams.size === 1)
    ntfy.publish({ message: `see ${url} or ${SECRET}`, title: SECRET })
    await until(() => bodies().length === 1)
    ntfy.streamOk = false; ntfy.drop()
    await new Promise<void>((r) => { ntfy.server.close(() => r()); ntfy.server.closeAllConnections() })
    await until(() => said.some((s) => /poll: ECONN/.test(s)))
    expect(tree() + said.join('\n')).not.toMatch(/nobody-may-see|127\.0\.0\.1|tk_private/)
    expect(bodies()).toEqual(['see <topic> or <topic>'])
  })
})

describe('the watch on the mirror', () => {
  const T0 = Date.parse('2026-12-26T12:00:00Z'), MIN = 60_000
  const iso = (m: number): string => new Date(T0 + m * MIN).toISOString()
  const put = (topics: MirrorStatus['topics']): void => writeFileSync(join(dir, 'status.json'), JSON.stringify({ pid: 1, at: iso(0), topics }))
  const pushes: string[] = []
  const check = (m: number, over: { up?: boolean; alive?: boolean; sent?: boolean } = {}) => checkMirror({
    dir, stateRoot: dir, now: T0 + m * MIN, daemonAlive: over.alive ?? true, netUp: async () => over.up ?? true,
    send: async (i) => { if (over.sent === false) return { sent: false, dryRun: false, status: 429 }; pushes.push(i.message); return { sent: true, dryRun: false, status: 200 } },
  })
  const run = async (from: number, to: number, over = {}): Promise<number[]> => { const at: number[] = []; for (let m = from; m <= to; m++) if ((await check(m, over)).length) at.push(m); return at }
  beforeEach(() => { pushes.length = 0 })

  it('says nothing where no mirror ran, and nothing while the stream lives', async () => {
    expect(await run(0, 30)).toEqual([])
    for (let m = 0; m < 30; m++) { put({ bion: { added: iso(-99), streamAt: iso(m) } }); expect(await check(m)).toEqual([]) }
  })
  it('faults once after 10 minutes, and again after a recovery', async () => {
    put({ bion: { added: iso(-99), streamAt: iso(0), pollAt: iso(9) } })
    expect(await run(0, 40)).toEqual([10])
    expect(pushes[0]).toMatch(/bion \(silent for 10 min; polling still works\)/)
    put({ bion: { added: iso(-99), streamAt: iso(41) } })
    expect(await run(41, 60)).toEqual([51])
    expect(readFileSync(join(dir, 'live-notify.log'), 'utf8')).toMatch(/stream of bion is back/)
  })
  it('counts only time with the network up and the machine awake', async () => {
    put({ bion: { added: iso(-99), streamAt: iso(0) } })
    expect(await run(0, 30, { up: false })).toEqual([])
    expect(await run(31, 35)).toEqual([]) // up again, then asleep
    expect(await run(300, 320)).toEqual([310])
  })
  it('leaves a dead daemon to its own page, and a stream that never came up is a fault', async () => {
    put({ bion: { added: iso(0) } })
    expect(await run(0, 20, { alive: false })).toEqual([])
    expect(await run(21, 40)).toEqual([31])
  })
  it('one dead topic of two is a fault; a refused push is tried again', async () => {
    const both = (m: number): void => put({ bion: { added: iso(-99), streamAt: iso(m) }, grey: { added: iso(-99), streamAt: iso(0) } })
    for (let m = 0; m < 10; m++) { both(m); await check(m, { up: false }) }
    both(10)
    await expect(check(10, { sent: false })).rejects.toThrow(/429/)
    both(11)
    expect(await check(11)).toEqual(['grey'])
  })
})

describe('history from our own records', () => {
  const topic: Topic = { label: 'bion', url: 'https://ntfy.sh/x' }
  const log = [
    '2026-12-20T10:00:00.000Z [ntfy] "Too old" prio=4 tags=bion sent (200)',
    '2026-12-21T17:32:26.163Z [ntfy] "Bion push check" prio=4 tags=bion sent (200)',
    '2026-12-21T17:42:21.056Z [ntfy] "Bion: kov3 sent a report" prio=4 tags=bion sent (200)',
    '2026-12-25T01:32:19.789Z [ntfy] "Bion: kov3 sent a report" prio=4 tags=bion queued for the daemon',
    '2026-12-25T03:43:12.828Z [ntfy] "Bion COMMS FAULT" sent (200) for 73c34434 (report, kov3 to desktop3)',
    '2026-12-25T05:00:00.000Z [ntfy] "Lost" prio=4 tags=bion refused by ntfy (429), kept for retry',
  ].join('\n')
  const checks = '[check-heartbeat] quiet-healthy (age=1s)\n2026-12-22T12:08:00-06:00  exit=0\n[check-heartbeat] alerted-stale (age=9213s)\n2026-12-22T12:09:12.7561502-06:00  exit=0\n2026-12-22T12:10:00-06:00  exit=0\n'
  const box = [
    { title: 'Bion: kov3 sent a report', message: 'Mail 40b885e9', priority: 4, tags: ['bion'], at: '2026-12-21T17:42:21.048Z' },
    { title: 'Bion: kov3 sent a report', message: 'Mail 634a66b5', priority: 4, tags: ['bion'], at: '2026-12-25T01:32:58.866Z' },
  ]
  const all = [...pushesInLog(log), ...pagesInCheckLog(checks)]
  it('joins the logs and the outbox, marks every entry, and can run again', () => {
    expect(reconstruct(topic, all, box, '2026-12-21', dir)).toBe(5)
    const e = readEntries(dir, 'bion')
    expect(e.map((x) => [x.time.slice(0, 16), x.title, x.body])).toEqual([
      ['2026-12-21T17:32', 'Bion push check', null], ['2026-12-21T17:42', 'Bion: kov3 sent a report', 'Mail 40b885e9'], ['2026-12-22T18:09', 'Bion daemon DOWN', null],
      ['2026-12-25T01:32', 'Bion: kov3 sent a report', 'Mail 634a66b5'], ['2026-12-25T03:43', 'Bion COMMS FAULT', null],
    ])
    expect(e.every((x) => x.source === 'reconstructed' && x.id === null && x.note)).toBe(true)
    expect(reconstruct(topic, all, box, '2026-12-21', dir)).toBe(0)
    expect(readEntries(dir, 'bion')).toHaveLength(5)
  })
})
