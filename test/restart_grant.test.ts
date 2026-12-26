import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sendMail } from '../src/cli/mail.js'
import { createWakeState, wakeTick } from '../src/daemon/wake.js'
import { checkGrant, readRestart, requestRestart, restartTick, type RestartDeps } from '../src/daemon/restart.js'
import { setState } from '../src/core/agentState.js'
import { pool } from '../src/db/pool.js'

// A daemon restart on Desktop's grant (mail 5ffc1897, 21 Dec 2026): restarts only, one per mail, never under a running round.

let root = '', mailRoot = '', sent: any[] = [], launched = 0
const T0 = Date.parse('2026-12-21T20:00:00Z'), OLD = '2026-12-21T19:00:00.000Z'
const mail = async (over: Record<string, any> = {}) => (await sendMail({ from: 'desktop3', to: 'kov3', intent: 'directive', refs: [], fields: { n: randomUUID(), 'restart-grant': 'yes', ...over.fields }, ...over.args }, { mailRoot })).message.id
const deps = (over: Partial<RestartDeps> = {}): RestartDeps => ({
  exec: pool(), startedAt: OLD, running: () => [], root, now: T0, launch: async () => { launched++ },
  send: async (agent, intent, note, fields) => { sent.push({ agent, intent, ...fields }) }, ...over,
})
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bion-rs-')); mailRoot = mkdtempSync(join(tmpdir(), 'bion-rm-')); sent = []; launched = 0 })

describe('the grant', () => {
  it('is a directive or answer of the agent\'s own desk with restart-grant=yes, named by any id a poll shows', async () => {
    const id = await mail()
    expect(await checkGrant('kov3', id.slice(0, 8), pool())).toBe(id)
    const answer = await mail({ args: { intent: 'answer' } })
    expect(await checkGrant('kov3', answer, pool())).toBe(answer)
    await expect(checkGrant('kov3', await mail({ fields: { 'restart-grant': 'no' } }), pool())).rejects.toThrow('no field restart-grant=yes')
    await expect(checkGrant('kov3', await mail({ args: { fields: { 'apply-now': 'restart-grant=yes' } } }), pool())).rejects.toThrow('no field restart-grant=yes')
    await expect(checkGrant('kov3', await mail({ args: { intent: 'status' } }), pool())).rejects.toThrow('a grant comes in')
    await expect(checkGrant('kov3', await mail({ args: { from: 'desktop2' } }), pool())).rejects.toThrow('only desktop3')
    await expect(checkGrant('kov2', id, pool())).rejects.toThrow('no mail')
    await expect(checkGrant('kov3', '%', pool())).rejects.toThrow('not a mail id')
  })
})

describe('the restart', () => {
  it('waits for running rounds, launches once, and the new daemon reports it; the mail is then used up', async () => {
    const id = await mail()
    await requestRestart('kov3', id, 'kov3/round x', pool(), root)
    await expect(requestRestart('kov3', id, 'x', pool(), root)).rejects.toThrow('already waiting')
    expect(await restartTick(deps({ running: () => ['kov2'] }))).toBe(true)
    expect(launched).toBe(0)
    expect(await restartTick(deps())).toBe(true)
    expect(await restartTick(deps({ now: T0 + 60_000 }))).toBe(true)
    expect([launched, sent.length]).toEqual([1, 0])
    expect(await restartTick(deps({ startedAt: new Date(T0 + 30_000).toISOString(), now: T0 + 60_000 }))).toBe(false)
    expect(sent).toMatchObject([{ agent: 'kov3', intent: 'status', result: 'restarted', grant: id }])
    expect(readRestart(root)).toBeNull()
    await expect(requestRestart('kov3', id, 'x', pool(), root)).rejects.toThrow('already used')
  })

  it('says so when it did not happen or could not start, and rounds go on', async () => {
    await requestRestart('kov3', await mail(), 'x', pool(), root)
    await restartTick(deps())
    expect(await restartTick(deps({ now: T0 + 6 * 60_000 }))).toBe(false)
    await requestRestart('kov3', await mail(), 'x', pool(), root)
    expect(await restartTick(deps({ launch: async () => { throw new Error('no task') } }))).toBe(false)
    expect(sent.map((s) => [s.intent, s.result])).toEqual([['blocked', 'not restarted'], ['blocked', 'not restarted']])
    expect(readRestart(root)).toBeNull()
  })

  it('a request that is not a grant is refused by the daemon too', async () => {
    const id = await mail()
    await requestRestart('kov3', id, 'x', pool(), root)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(root, 'restart.json'), JSON.stringify({ ...readRestart(root), grant: await mail({ fields: { 'restart-grant': 'no' } }) }))
    expect(await restartTick(deps())).toBe(false)
    expect([launched, sent[0].result]).toEqual([0, 'refused'])
  })

  it('no new round starts while it waits', async () => {
    await setState('kov3', 'idle', { stateRoot: root, mailRoot, now: new Date(T0 - 10 * 60_000) })
    await mail()
    let woke = 0
    const opts = { agents: ['kov3'], stateRoot: root, mailRoot, sendPacket: async () => {}, push: async () => {}, notify: async () => {}, spawnWake: () => { woke++; return { pid: process.pid, exitCode: null } } }
    expect((await wakeTick(createWakeState(), { ...opts, hold: true }, T0)).at(-1)!.why).toBe('a daemon restart is waiting')
    expect(woke).toBe(0)
    await wakeTick(createWakeState(), opts, T0)
    expect(woke).toBe(1)
  })
})
