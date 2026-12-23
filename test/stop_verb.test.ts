import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatPollResult, pollMail, sendMail } from '../src/cli/mail.js'
import { isAsleep, patchState, readState, setSleepFlag, clearSleepFlag } from '../src/core/agentState.js'
import { createDirectiveTask } from '../src/core/directiveTasks.js'
import { claimLane, laneHolder } from '../src/core/lane.js'
import { liveWakeRun, patchWakeRecord, pidAlive, readWakeRecord } from '../src/core/wakeRecord.js'
import { runDaemon } from '../src/daemon/daemon.js'
import { killRound, processes, stopTick, tree, type StopDeps } from '../src/daemon/stop.js'
import { createWakeState, wakeTick, type WakeOptions, type WakeState } from '../src/daemon/wake.js'
import { routePacket } from '../src/core/routing.js'
import { pool, query } from '../src/db/pool.js'
import { listBox } from '../src/mailbox/mailbox.js'

// The enforced stop (R14 Part C). The rounds here are stub processes: a node that starts a node that starts a node.

const A = 'kov3', DESK = 'desktop3'
let root = '', mailRoot = '', ws: WakeState, sent: { intent: string; note: string; f: Record<string, string> }[] = []
const stubs: ChildProcess[] = [], pids: number[] = []
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(ok: () => boolean, ms = 15_000): Promise<void> { for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error('timed out'); await wait(50) } }

/** A round of three generations. `session` is on its command line, as the real one's is. */
async function stub(session: string): Promise<{ child: ChildProcess; all: number[] }> {
  const file = join(root, `${session}.pids`).replace(/\\/g, '/')
  const leaf = `require('fs').appendFileSync('${file}', process.pid + ' '); setInterval(() => {}, 1000)`
  const mid = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], { stdio: 'ignore' }); ${leaf}`
  const top = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(mid)}], { stdio: 'ignore' }); ${leaf}`
  const child = spawn(process.execPath, ['-e', top, session], { stdio: 'ignore', windowsHide: true })
  stubs.push(child)
  await until(() => existsSync(file) && readFileSync(file, 'utf8').trim().split(' ').length === 3)
  const all = readFileSync(file, 'utf8').trim().split(' ').map(Number)
  pids.push(...all)
  return { child, all }
}
const deps = (over: Partial<StopDeps> = {}): StopDeps => ({ exec: pool(), agents: [A], stateRoot: root, mailRoot, send: async (_a, intent, note, f) => { sent.push({ intent, note, f }) }, ...over })
const stop = async (note = 'stop now') => (await sendMail({ from: DESK, to: A, intent: 'stop', refs: [], fields: {}, note }, { mailRoot })).message.id
const status = async (id: string) => (await query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [id])).rows[0]!.status
/** A claimed task, and a full round of `kov3` at work on it. */
async function round(): Promise<{ task: string; session: string; child: ChildProcess; all: number[]; log: string }> {
  const sentMail = await sendMail({ from: DESK, to: A, intent: 'directive', refs: [], fields: { n: randomUUID() }, note: 'build it' }, { mailRoot })
  await pollMail({ as: A }, { mailRoot })
  const task = sentMail.task!.id, session = randomUUID(), s = await stub(session), log = join(root, `${session}.log`)
  writeFileSync(log, '')
  patchState(A, { state: 'working', since: new Date().toISOString(), ts: new Date().toISOString(), session_id: session, current_task: { id: task, status: 'in_progress', message_ref: null, since: '' } } as any, root)
  patchWakeRecord(A, { run: { pid: s.child.pid!, startedAt: new Date(Date.now() - 1000).toISOString(), maxRunMs: 3_600_000, profile: 'full', sessionId: session, log, ids: [], task } }, root)
  return { task, session, log, ...s }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'bion-stop-')); mailRoot = mkdtempSync(join(tmpdir(), 'bion-smail-')); ws = createWakeState(); sent = []
  await query(`UPDATE tasks SET status = 'done' WHERE owner = $1 AND status IN ('queued','claimed','in_progress')`, [A]) // left by other tests in the shared database
  patchWakeRecord(A, { requeued: undefined })
  await stopTick(createWakeState(), deps({ send: async () => {}, killRound: async () => ({ ok: true, ended: 0 }) })) // and their stop mails
})
afterEach(() => { for (const c of stubs.splice(0)) c.kill(); for (const p of pids.splice(0)) try { process.kill(p) } catch { /* gone, as it should be */ } })

describe('the order', () => {
  it('only an agent\'s own Desk gives it, only to an implementer; two alike both count; a sleeper sleeps on', async () => {
    await expect(sendMail({ from: 'desktop2', to: A, intent: 'stop', refs: [], fields: { a: '1' } }, { mailRoot })).rejects.toThrow('only desktop3 may stop kov3')
    await expect(sendMail({ from: A, to: DESK, intent: 'stop', refs: [], fields: { a: '1' } }, { mailRoot })).rejects.toThrow('no rounds to stop')
    setSleepFlag(A, 'test')
    const a = await stop()
    await wait(5)
    expect(await stop()).not.toBe(a)
    expect(isAsleep(A)).toBe(true)
    clearSleepFlag(A)
  })
  it('a stop that reached the database another way, from someone else, is refused by the daemon too', async () => {
    const r = await round()
    await routePacket({ sender: 'desktop2', recipient: A, type: 'stop', origin: 'desktop2', body: `@intent stop\n@field n=${randomUUID()}\n`, mailRoot })
    expect((await stopTick(ws, deps()))[0]!.result).toBe('refused')
    expect(r.all.every(pidAlive)).toBe(true)
    expect(await status(r.task)).toBe('claimed')
  })
})

describe('a running round', () => {
  it('its whole tree dies, the task is queued again, the round is marked cut, the Desk is told', async () => {
    const r = await round()
    ws.running[A] = r.child
    const id = await stop()
    expect(await stopTick(ws, deps())).toEqual([{ agent: A, mail: id, result: 'stopped' }])
    expect(r.all.map(pidAlive)).toEqual([false, false, false])
    expect(await status(r.task)).toBe('queued')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ intent: 'report', f: { result: 'stopped', task: r.task, requeued: 'yes' } })
    expect(Number(sent[0]!.f.processes)).toBeGreaterThanOrEqual(3) // Windows adds a console host
    const ev = await query<{ payload: any }>(`SELECT payload FROM events WHERE dedup_key = $1`, [`agent.round.cut:${id}`])
    expect(ev.rows[0]!.payload).toMatchObject({ agent: A, by: DESK, task: r.task, session: r.session })
    expect(readFileSync(r.log, 'utf8')).toContain('stopped by desktop3')
    expect(readState(A, root)).toMatchObject({ state: 'down', why: 'round stopped by desktop3' })
    expect([liveWakeRun(A, root), laneHolder(A, root), listBox(A, 'unread', mailRoot)]).toEqual([null, null, []])
    expect(await stopTick(ws, deps())).toEqual([]) // once
  })

  it('works when the round has already polled the packet, and when the daemon was restarted since the round began', async () => {
    const r = await round()
    await stop()
    expect((await pollMail({ as: A }, { mailRoot })).consumed).toHaveLength(1)
    expect((await stopTick(createWakeState(), deps()))[0]!.result).toBe('stopped') // no child handle: known by its session id
    expect(r.all.some(pidAlive)).toBe(false)
  })

  it('a pid that now belongs to another program is not killed', async () => {
    const r = await round()
    patchWakeRecord(A, { run: { ...readWakeRecord(A, root).run!, sessionId: randomUUID() } }, root)
    await stop()
    expect((await stopTick(ws, deps()))[0]!.result).toBe('nothing running')
    expect(r.all.every(pidAlive)).toBe(true)
  })

  it('a round started after the stop was sent is left alone, and so is a window', async () => {
    const r = await round()
    await stop()
    patchWakeRecord(A, { run: { ...readWakeRecord(A, root).run!, startedAt: new Date(Date.now() + 5000).toISOString() } }, root)
    expect((await stopTick(ws, deps()))[0]!.result).toBe('nothing running')
    expect(sent[0]!.f['newer-round']).toContain('left alone')
    expect(r.all.every(pidAlive)).toBe(true)
    expect(readWakeRecord(A, root).hold).toBeUndefined()
    patchWakeRecord(A, { run: undefined }, root)
    claimLane(A, { session: 'w1', kind: 'window' }, { root })
    await stop('again')
    await stopTick(ws, deps())
    expect(sent[1]!.f.window).toContain('out of the daemon\'s reach')
    expect(laneHolder(A, root)!.session).toBe('w1')
  })

  it('a round that will not die is reported, and stays on the books as running', async () => {
    const r = await round()
    await stop()
    expect((await stopTick(ws, deps({ killRound: async () => ({ ok: false, why: 'access denied' }) })))[0]!.result).toBe('not stopped')
    expect(sent[0]).toMatchObject({ intent: 'blocked', f: { reason: 'access denied', task: r.task } })
    expect([await status(r.task), !!liveWakeRun(A, root)]).toEqual(['claimed', true])
  })

  it('a report that cannot be sent is sent on the next look, and still says what was cut', async () => {
    const r = await round()
    await stop()
    await expect(stopTick(ws, deps({ send: async () => { throw new Error('database gone') } }))).rejects.toThrow('database gone')
    expect(r.all.some(pidAlive)).toBe(false)
    expect((await stopTick(ws, deps()))[0]!.result).toBe('stopped')
    expect(sent[0]!.f).toMatchObject({ task: r.task, result: 'stopped' })
  })
})

describe('after a stop', () => {
  const opts = (over: Partial<WakeOptions> = {}): WakeOptions => ({ agents: [A], stateRoot: root, mailRoot, exec: pool(), profileFor: () => 'full', sendPacket: async () => {}, push: async () => { throw new Error('no push') }, notify: async () => { throw new Error('no FAULT') }, spawnWake: () => ({ pid: process.pid, exitCode: null }), ...over })
  const later = (min: number) => Date.now() + min * 60_000

  it('no round and no FAULT, whatever was waiting, until new mail; then the poll takes the task up again', async () => {
    const r = await round()
    ws.running[A] = r.child
    await sendMail({ from: DESK, to: A, intent: 'note', refs: [], fields: { n: randomUUID() } }, { mailRoot }) // unread when the stop comes
    await stop()
    await stopTick(ws, deps())
    await until(() => r.child.exitCode !== null || r.child.signalCode !== null)
    for (const m of [3, 10, 600]) expect((await wakeTick(ws, opts(), later(m))).at(-1)!.why).toBe('stopped by desktop3')
    await sendMail({ from: DESK, to: A, intent: 'go', refs: [], fields: { n: randomUUID() }, note: 'go on' }, { mailRoot })
    expect((await wakeTick(ws, opts(), later(601))).at(-1)!.action).toBe('woke')
    patchWakeRecord(A, { requeued: readWakeRecord(A, root).requeued }) // the poll reads the default state folder
    const p = await pollMail({ as: A }, { mailRoot })
    expect(p.requeued!.map((t) => [t.id, t.status])).toEqual([[r.task, 'claimed']])
    expect(formatPollResult(p)).toContain(`[requeued] task ${r.task}`)
    expect((await pollMail({ as: A }, { mailRoot })).requeued).toBeUndefined()
  })

  it('a round about to start and a stop never pass each other', async () => {
    await sendMail({ from: DESK, to: A, intent: 'note', refs: [], fields: { n: randomUUID() } }, { mailRoot })
    patchState(A, { state: 'idle', since: new Date(Date.now() - 600_000).toISOString(), ts: new Date().toISOString() } as any, root)
    await stop()
    // the stop looks while the start is being prepared: it waits
    let during: unknown
    await wakeTick(ws, opts({ preflight: async () => { during = await stopTick(ws, deps()); return 'not now' } }), Date.now())
    expect(during).toEqual([])
    patchWakeRecord(A, { fail: undefined }, root)
    // the stop is done first: the start, already past its checks, is called off
    ws.stopping[A] = true
    expect((await wakeTick(ws, opts(), Date.now())).at(-1)!.why).toBe('being stopped')
  })
})

describe('the process tree', () => {
  it('follows parents to children, and not into a reused pid', () => {
    const p = (pid: number, ppid: number, born: string) => ({ pid, ppid, born, cmd: '' })
    const all = [p(1, 0, 'a'), p(2, 1, 'b'), p(3, 2, 'c'), p(4, 9, 'c'), ...(process.platform === 'win32' ? [p(5, 2, 'a')] : [])]
    expect(tree(all, 1).map((x) => x.pid)).toEqual([1, 2, 3])
    expect(tree(all, 7)).toEqual([])
  })
  it('a list that fails still lets a round the daemon owns be ended; one it does not own is left', async () => {
    const r = await round(), run = readWakeRecord(A, root).run!, broken = async () => { throw new Error('no list') }
    expect(await killRound(run, false, broken)).toMatchObject({ ok: false })
    expect(r.all.every(pidAlive)).toBe(true)
    expect(await killRound(run, true, broken)).toMatchObject({ ok: true })
    expect(pidAlive(r.child.pid!)).toBe(false)
  })
  it('sees this very process, with its command line', async () => {
    expect((await processes()).find((p) => p.pid === process.pid)?.cmd).toMatch(/node/i)
  })
})

describe('the daemon', () => {
  it('carries a stop out within seconds, between two ticks', async () => {
    const r = await round()
    const quiet = { watchGit: false, watchTests: false, watchCI: false, reconcileOnStart: false, cluster: false as const, intervalMs: 60_000, notify: async () => ({ sent: false }) as any }
    const loop = runDaemon({ ...quiet, heartbeatPath: join(root, 'hb.json'), pidfile: join(root, 'd.pid'), wake: { agents: [A], stateRoot: root, mailRoot, exec: pool(), sendPacket: async (_a, intent, note, f) => { sent.push({ intent, note, f }) }, push: async () => {}, notify: async () => {}, spawnWake: () => { throw new Error('no new round') } } })
    await until(() => existsSync(join(root, 'hb.json')))
    const t0 = Date.now()
    await stop()
    await until(() => sent.some((s) => s.f.result === 'stopped'), 20_000)
    const took = Date.now() - t0
    process.emit('SIGTERM', 'SIGTERM')
    await loop
    expect(r.all.some(pidAlive)).toBe(false)
    console.log(`stop took ${took} ms from mail to report`)
    expect(took).toBeLessThan(15_000)
  })
})
