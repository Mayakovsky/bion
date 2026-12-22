import { describe, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enqueueOutbox, drainOutbox, query, reconcile, runDaemon, withTransaction, type NotifyInput } from '../src/index.js'
import { waitForNetwork } from '../src/daemon/daemon.js'
import { checkHeartbeat, RESTART_MAX, type RestartResult, type SessionInfo } from '../src/cli/checkHeartbeat.js'
import { repoPath } from '../src/paths.js'

// 22 Dec 2026, 12:00:43: 18 s after a reboot the daemon's first push found no network and ended the daemon; the task never retried
// (exit code lost) and the heartbeat checker only wrote it down. Directive cbd371ef.

const noNetwork = async (): Promise<never> => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }
const tmp = (name: string) => { const d = join(tmpdir(), `bion-${name}-${randomUUID()}`); mkdirSync(d, { recursive: true }); return d }
const statusOf = async (key: string) => (await query<{ status: string }>(`SELECT status FROM outbox WHERE dedup_key = $1`, [key])).rows[0]?.status
const queueNotify = (key: string) => withTransaction((c) => enqueueOutbox({ kind: 'notify', dedupKey: key, payload: { title: 't', message: key } }, c))

describe('a push that fails is never fatal', () => {
  it('the daemon starts, ticks and keeps its pushes queued with no network; the next drain sends them', async () => {
    const old = `notify:test:${randomUUID()}`, orphan = `notify:test:${randomUUID()}`
    await queueNotify(old)
    await queueNotify(orphan)
    await query(`UPDATE outbox SET status = 'sending' WHERE dedup_key = $1`, [orphan])
    const dir = tmp('boot')
    let ticks = 0
    await runDaemon({
      intervalMs: 50, heartbeatPath: join(dir, 'heartbeat.json'), pidfile: join(dir, 'pid'), cluster: false,
      watchGit: false, watchTests: false, watchCI: false,
      network: { probe: noNetwork, maxMs: 60, everyMs: 10 }, notify: noNetwork,
      onTick: async () => { expect(await statusOf(old)).not.toBe('sending'); ticks++; process.emit('SIGTERM') },
    })
    expect(ticks).toBe(1) // reached the loop
    const sent: string[] = []
    await queueNotify(`${old}:b`)
    await reconcile({ notify: async (i: NotifyInput) => (sent.push(i.message), { sent: true, dryRun: false }) })
    expect(sent).toContain(`${old}:b`)
    for (const k of [old, orphan]) expect(await statusOf(k)).toBe('done')
  })

  it('reconcile puts an orphaned push back in the queue when the send fails', async () => {
    const key = `notify:test:${randomUUID()}`
    await queueNotify(key)
    await query(`UPDATE outbox SET status = 'sending' WHERE dedup_key = $1`, [key])
    await expect(reconcile({ notify: noNetwork })).rejects.toThrow('fetch failed')
    expect(await statusOf(key)).toBe('pending')
    await drainOutbox({ notify: async () => ({ sent: true, dryRun: false }) })
    expect(await statusOf(key)).toBe('done')
  })

  it('a failed push does not hold up the mail queued behind it, and is tried once per drain', async () => {
    const keys = [`notify:test:${randomUUID()}`, `notify:test:${randomUUID()}`], pub = `publish:test:${randomUUID()}`
    const finalPath = join(tmp('mail'), 'kov', 'unread', 'x.md')
    for (const k of keys) await queueNotify(k)
    await withTransaction((c) => enqueueOutbox({ kind: 'publish', dedupKey: pub, payload: { messageId: `none-${randomUUID()}`, finalPath, body: 'mail' } }, c))
    let tries = 0
    await expect(drainOutbox({ notify: async () => (tries++, noNetwork()) })).rejects.toThrow('fetch failed')
    expect(tries).toBe(1)
    expect(readFileSync(finalPath, 'utf8')).toBe('mail')
    for (const k of keys) expect(await statusOf(k)).toBe('pending')
    await drainOutbox({ notify: async () => ({ sent: true, dryRun: false }) }) // leave the queue empty
  })

  it('the network wait ends when the network is up, and gives up after its limit', async () => {
    const probe = vi.fn().mockRejectedValueOnce(new Error('x')).mockRejectedValueOnce(new Error('x')).mockResolvedValue(1)
    expect(await waitForNetwork({ probe, everyMs: 5 })).toBe(true)
    expect(probe).toHaveBeenCalledTimes(3)
    expect(await waitForNetwork({ probe: noNetwork, everyMs: 5, maxMs: 30 })).toBe(false)
  })
})

/** One check a minute. `beating(m)` = the heartbeat is fresh at minute m. */
async function replay(minutes: number, o: { beating?: (m: number) => boolean; result?: RestartResult; session?: SessionInfo | null; push?: (m: number) => { sent: boolean; dryRun: boolean; status?: number } }) {
  const dir = tmp('resurrect'), hbPath = join(dir, 'heartbeat.json'), statePath = join(dir, 'state.json')
  const t0 = Date.UTC(2026, 11, 22, 18, 0, 0)
  const pages: string[] = [], restarts: number[] = []
  let lastBeat = t0
  for (let m = 1; m <= minutes; m++) {
    const now = t0 + m * 60_000
    if (o.beating?.(m)) lastBeat = now
    writeFileSync(hbPath, JSON.stringify({ pid: 1, ts: new Date(lastBeat).toISOString(), tick: 1, mode: {} }))
    await checkHeartbeat({
      hbPath, statePath, now, session: async () => o.session ?? null,
      restart: async () => (restarts.push(m), o.result ?? { outcome: 'started', why: '' }),
      notify: async (i) => { const r = o.push?.(m) ?? { sent: true, dryRun: false }; if (r.sent) pages.push(`${m} ${i.title}`); return r },
    }).catch(() => {})
  }
  return { pages, restarts }
}

describe('the heartbeat checker restarts a dead daemon', () => {
  it('restarts with the DOWN page, and says so once when it recovers', async () => {
    const { pages, restarts } = await replay(12, { beating: (m) => m >= 6 })
    expect(restarts).toEqual([5]) // stale from minute 4, confirmed at 5
    expect(pages).toEqual(['5 Bion daemon DOWN', '6 Bion daemon recovered'])
  })

  it('tries 3 times, 5 min apart, then pages once that restarts keep failing; tries again after an hour', async () => {
    const { pages, restarts } = await replay(66, {})
    expect(restarts).toEqual([5, 10, 15, 65])
    expect(pages).toEqual(['5 Bion daemon DOWN', '20 Bion daemon: restarts keep failing'])
  })

  it('a daemon that comes up and dies again uses the same 3 tries', async () => {
    const { restarts } = await replay(60, { beating: (m) => m % 6 === 0 })
    expect(restarts.length).toBe(RESTART_MAX)
  })

  it('restarts even when the page cannot go out, and pages as soon as it can', async () => {
    const { pages, restarts } = await replay(9, { push: (m) => { if (m < 7) throw new Error('fetch failed'); return m === 7 ? { sent: false, dryRun: false, status: 503 } : { sent: true, dryRun: false } } })
    expect(restarts).toEqual([5])
    expect(pages).toEqual(['8 Bion daemon DOWN'])
  })

  it('a restart held back for a running round uses no try; nobody logged in means no restart', async () => {
    expect((await replay(9, { result: { outcome: 'held', why: 'round' } })).restarts).toEqual([5, 6, 7, 8, 9])
    const off = await replay(9, { session: { bootMs: 0, logonMs: null } })
    expect(off.restarts).toEqual([])
    expect(off.pages).toEqual(['5 Bion daemon DOWN'])
  })
})

describe('run-daemon.ps1', () => {
  const run = (dir: string, body: string) => {
    const script = join(dir, 'stub.mts')
    writeFileSync(script, body)
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `& '${repoPath('scripts', 'run-daemon.ps1')}' -Script '${script}' -LogDir '${dir}' -Task '' -Retries 2 -WaitSeconds 0; exit $LASTEXITCODE`]
    return new Promise<{ code: number; launches: number }>((done) =>
      execFile('powershell.exe', args, { cwd: repoPath(), windowsHide: true }, (err) =>
        done({ code: err ? Number(err.code) : 0, launches: readFileSync(join(dir, 'daemon.log'), 'utf8').split('launch ').length - 1 })))
  }
  it.runIf(process.platform === 'win32')('retries a crash, passes the exit code on, and leaves a clean exit alone', async () => {
    const [crash, clean] = await Promise.all([run(tmp('wrap'), 'process.exit(7)'), run(tmp('wrap'), 'process.exit(0)')])
    expect(crash).toEqual({ code: 7, launches: 3 })
    expect(clean).toEqual({ code: 0, launches: 1 })
  })
})
