import { beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adoptUnnoticed, delivered, faultBlocked, faultUndelivered, heldNotices, hold, type Held } from '../src/notify/delivery.js'
import type { NotifyInput } from '../src/notify/ntfy.js'
import { faultStalled, STALL_MS } from '../src/notify/stall.js'

// Packets are written an hour in the past; the moves below stamp the real present, as a poll does.
const min = 60_000
let root = '', mailRoot = '', t0 = 0, n = 0, rings: NotifyInput[] = [], lines: string[] = []
const send = async (i: NotifyInput) => { rings.push(i); return { sent: true, dryRun: false, status: 200 } }
const look = (at: number, how = send as Parameters<typeof faultStalled>[0]) => faultStalled(how, { root, mailRoot, now: at })
/** The daemon's tick: every STALL line that is held goes into the Desk chat. */
const type = (): void => { for (const h of heldNotices(root)) if (h.intent === 'stall') { lines.push(h.line); delivered(h.id, root) } }
const lookAndType = async (at: number) => { const s = await look(at); type(); return s }
const file = (who: string, box: string, id: string): string => { mkdirSync(join(mailRoot, who, box), { recursive: true }); return join(mailRoot, who, box, `${id}.md`) }
const mail = (to: string, intent: string, by: string | null, at = t0, box = 'unread'): string => {
  const id = `m${++n}-test-packet`, p = file(to, box, id)
  writeFileSync(p, `@intent ${intent}\n${by ? `@field sent-by=${by}\n` : ''}@note private words\n`)
  utimesSync(p, at / 1000, at / 1000)
  return id
}
const state = (agent: string, s: string): void => writeFileSync(join(root, `${agent}.json`), JSON.stringify({ agent, state: s }))
const move = (who: string, id: string, to: string): void => renameSync(file(who, 'unread', id), file(who, to, id))

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bion-stall-')); mailRoot = join(root, 'mail'); rings = []; lines = []
  t0 = Math.floor(Date.now() / 1000) * 1000 - 60 * min // whole seconds: Linux cuts a file time to the microsecond, so a mail could look older than it is at an exact mark
  writeFileSync(join(root, 'stall.json'), JSON.stringify({ since: new Date(t0 - min).toISOString(), rung: [] }))
})

describe('something waits on a Desk that does not act', () => {
  it('26 Dec, replayed: a phone answer sent by the daemon lies unread while the agent waits; one line in the chat within a check of 10 minutes, ids only, and no ring', async () => {
    const id = mail('desktop3', 'report', 'kov3/daemon')
    state('kov3', 'idle')
    expect(await look(t0 + STALL_MS)).toEqual([])
    expect(await look(t0 + STALL_MS + min)).toMatchObject([{ key: id, who: 'kov3', desk: 'desktop3' }])
    expect(await look(t0 + STALL_MS + 2 * min)).toEqual([])
    type()
    expect(rings).toEqual([])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`STALL: kov3 waits on desktop3 for 11 min: report ${id.slice(0, 8)}, sent by the daemon. Poll and answer`)
    expect(lines[0]).not.toContain('private')
  })
  it('any sender, any Desk, an intent nobody knows; never plumbing; the agent at work does not hide its unread mail', async () => {
    state('kov3', 'working')
    const loud = [mail('desktop3', 'report', 'kov3/round x'), mail('desktop', 'question', null), mail('desktop2', 'odd-news', 'kov2/round x'), mail('desktop4', 'question', 'desktop3')]
    mail('desktop3', 'status', 'kov3/daemon'); mail('desktop', 'review', null)
    expect((await lookAndType(t0 + 11 * min)).map((s) => s.key).sort()).toEqual(loud.sort())
    expect(lines).toHaveLength(1)
  })
  it('an agent that asked, or a round that reported, rings also when the poll threw the mail out; not while the agent works', async () => {
    const q = mail('desktop3', 'blocked', 'kov3/round x'), r = mail('desktop2', 'report', 'kov2/round x')
    move('desktop3', q, 'flagged'); move('desktop2', r, 'flagged')
    state('kov3', 'working'); state('kov2', 'working')
    expect(await look(t0 + 11 * min)).toEqual([])
    state('kov3', 'idle'); state('kov2', 'down')
    expect((await look(t0 + 12 * min)).map((s) => [s.key, s.leg]).sort()).toEqual([[q, 'agent'], [r, 'round']].sort())
  })
  it('a poll that took mail, or a mail from the Desk, is an act; one before the mail came is not', async () => {
    const a = mail('desktop3', 'report', 'kov3/round x')
    mail('kov3', 'answer', null, t0 - min / 2, 'read')
    expect(await look(t0 + 11 * min)).toHaveLength(1)
    mail('desktop2', 'question', 'kov2/round x'); mail('kov2', 'answer', null, t0 + min)
    const c = mail('desktop4', 'ready', 'kov4/round x'); move('desktop4', c, 'read'); mail('desktop4', 'report', 'kov4/round x')
    expect(await look(t0 + 11 * min)).toEqual([])
    move('desktop3', a, 'read')
    const later = mail('desktop3', 'report', 'kov3/round x', Date.now() + min) // after the Desk's last act: a new wait
    expect(await look(Date.now() + 12 * min)).toMatchObject([{ key: later }])
  })
  it('a question, a need or a block that was only read still waits, also while the agent works; a mail ends it', async () => {
    state('kov3', 'working')
    const asked = ['question', 'need', 'blocked'].map((i) => mail('desktop3', i, 'kov3/round x'))
    const rest = ['report', 'ready', 'done'].map((i) => mail('desktop3', i, 'kov3/round x'))
    for (const id of [...asked, ...rest]) move('desktop3', id, 'read')
    expect((await lookAndType(t0 + 11 * min)).map((s) => s.key).sort()).toEqual(asked.sort())
    expect(await look(t0 + 20 * min)).toEqual([])
    const again = mail('desktop3', 'question', 'kov3/round x', t0 + 40 * min); move('desktop3', again, 'read')
    mail('kov3', 'answer', null, t0 + 45 * min)
    expect(await look(t0 + 55 * min)).toEqual([])
  })
  it('all that waits goes in one line; mail from before the net existed never does', async () => {
    mail('desktop3', 'report', 'kov3/round x', t0 - 5 * min)
    mail('desktop3', 'report', 'kov3/round x'); mail('desktop3', 'done', 'kov3/round x', t0 + 5 * min)
    expect(await lookAndType(t0 + 11 * min)).toHaveLength(2)
    expect(await look(t0 + 20 * min)).toEqual([])
    expect(lines).toHaveLength(1)
  })
  it('ntfy refuses or is down: tried again at the next check; the older net does not ring for the same mail', async () => {
    const id = mail('desktop3', 'report', 'kov3/daemon')
    hold({ id, packet: `${id}.md`, from: 'kov3', to: 'desktop3', intent: 'report', line: 'l', at: new Date(t0).toISOString(), pushKey: 'k' }, root)
    await expect(look(t0 + 11 * min, async () => ({ sent: false, dryRun: false, status: 429 }))).rejects.toThrow(/429/)
    await expect(look(t0 + 12 * min, async () => { throw new TypeError('fetch failed') })).rejects.toThrow()
    expect(await look(t0 + 13 * min)).toHaveLength(1)
    expect(heldNotices(root)[0]!.pushed?.by).toBe('fault')
  })
})

describe('the ladder: the Desk chat first, the phone last', () => {
  it('the Desk clears it in time: the phone stays silent', async () => {
    mail('desktop3', 'need', 'kov3/round x'); state('kov3', 'idle')
    expect(await lookAndType(t0 + 11 * min)).toMatchObject([{ via: 'chat' }])
    await look(t0 + 12 * min)
    mail('kov3', 'answer', null, t0 + 14 * min)
    for (let m = 15; m < 60; m++) expect(await look(t0 + m * min)).toEqual([])
    expect(lines).toHaveLength(1)
    expect(rings).toEqual([])
  })
  it('the Desk stays silent: one ring 10 minutes after the line was typed, not after it was made', async () => {
    const id = mail('desktop3', 'need', 'kov3/round x'); state('kov3', 'idle')
    await look(t0 + 11 * min)
    expect(await look(t0 + 12 * min)).toEqual([])
    type()
    for (let m = 13; m <= 23; m++) expect(await look(t0 + m * min)).toEqual([])
    expect(await look(t0 + 24 * min)).toMatchObject([{ key: id, via: 'phone' }])
    for (let m = 25; m < 60; m++) await look(t0 + m * min)
    expect(rings).toHaveLength(1)
    expect(rings[0]!.message).toMatch(/^kov3 waits on desktop3 for 24 min: need \w+[^]*told in its chat 11 min ago and has not cleared it/)
  })
  it('the line cannot be typed: the phone after 2 minutes, once, and the older nets stay quiet; a stall that ends takes its line along', async () => {
    mail('desktop3', 'report', 'kov3/round x'); state('kov3', 'idle')
    const check = async (at: number) => { const s = await look(at); await faultUndelivered(send, root, at); await faultBlocked(send, root, at); return s }
    await check(t0 + 11 * min)
    expect(await check(t0 + 13 * min)).toEqual([])
    expect(await check(t0 + 14 * min)).toMatchObject([{ via: 'phone' }])
    expect(rings[0]!.message).toContain('The chat line cannot be typed.')
    for (let m = 15; m < 40; m++) await check(t0 + m * min)
    expect(rings).toHaveLength(1)
    expect(heldNotices(root)).toHaveLength(1)
    mail('kov3', 'answer', null, t0 + 40 * min)
    await check(t0 + 41 * min)
    expect(heldNotices(root)).toEqual([])
  })
  it('ntfy refuses the ring: tried again; a new stall meanwhile gets a line of its own', async () => {
    mail('desktop3', 'need', 'kov3/round x'); state('kov3', 'idle')
    await lookAndType(t0 + 11 * min); await look(t0 + 12 * min)
    const second = mail('desktop2', 'need', 'kov2/round x', t0 + 12 * min)
    await expect(look(t0 + 23 * min, async () => ({ sent: false, dryRun: false, status: 429 }))).rejects.toThrow(/429/)
    type()
    expect(lines[1]).toContain(second.slice(0, 8))
    expect(await look(t0 + 24 * min)).toMatchObject([{ via: 'phone', desk: 'desktop3' }])
    expect(await look(t0 + 35 * min)).toMatchObject([{ via: 'phone', key: second }])
    expect(rings).toHaveLength(2)
  })
})

describe('the short fuse: an agent stands still on a question nobody could be shown', () => {
  const owe = (id: string, blocked?: Held['blocked']): void => hold({ id, packet: `${id}.md`, from: 'kov3', to: 'desktop3', intent: 'question', line: 'private words', at: new Date(t0).toISOString(), pushKey: 'k', pushed: { at: new Date(t0).toISOString(), by: 'outbox' }, blocked }, root)
  it('rings after 2 minutes, behind a lock too; a typed line, a report or an agent at work keeps 10', async () => {
    const id = mail('desktop3', 'blocked', 'kov3/round x')
    state('kov3', 'idle')
    expect(await look(t0 + 3 * min)).toEqual([]) // its line was typed: nothing is owed
    owe(id)
    state('kov3', 'working')
    expect(await look(t0 + 3 * min)).toEqual([])
    state('kov3', 'idle')
    expect(await look(t0 + 2 * min)).toEqual([])
    expect(await look(t0 + 3 * min)).toMatchObject([{ key: id }])
    const r = mail('desktop3', 'report', 'kov3/round x', t0 + 5 * min); owe(r)
    expect(await look(t0 + 9 * min)).toEqual([])
    expect(await look(t0 + 16 * min)).toMatchObject([{ key: r }])
  })
  it('a question its sender never announced rings after 2 minutes too, once, and its line is owed; a report keeps 10, an announced one is left alone', async () => {
    const check = async (at: number) => { adoptUnnoticed(['desktop3'], { root, mailRoot, now: at }); const s = await look(at); await faultUndelivered(send, root, at); return s } // as cli/checkHeartbeat.ts does
    await check(t0 - min / 2) // the record of announced mail begins
    state('kov3', 'idle')
    const r = mail('desktop3', 'report', 'kov3/round x', t0 - 1000), q = mail('desktop3', 'need', 'kov3/round x')
    expect(await check(t0 + 1.9 * min)).toEqual([])
    expect(heldNotices(root)).toEqual([])
    expect((await check(t0 + 3 * min)).map((s) => s.key).sort()).toEqual([q, r].sort()) // what else waits goes along
    expect(heldNotices(root).map((h) => h.packet)).toEqual([`${q}.md`])
    for (let m = 4; m < 10; m++) await check(t0 + m * min)
    expect(rings).toHaveLength(1)
    const told = mail('desktop3', 'need', 'kov3/round x', t0 + 20 * min)
    owe(told); delivered(told, root)
    expect(await check(t0 + 23 * min)).toEqual([])
    expect(heldNotices(root).map((h) => h.id)).not.toContain(told)
  })
  it('says what keeps the line out, and the blocked-line fault does not ring for the same thing again', async () => {
    const id = mail('desktop3', 'question', 'kov3/round x')
    state('kov3', 'down')
    owe(id, { since: new Date(t0).toISOString(), draft: false, chat: 'expected the conversation <<Our desk>>' })
    expect(await look(t0 + 3 * min)).toHaveLength(1)
    expect(rings[0]!.message).toMatch(/kov3 waits on desktop3 for 3 min[^]*another chat: expected the conversation <<Our desk>>/)
    expect(rings[0]!.message).not.toContain('private')
    expect(await faultBlocked(send, root, t0 + 4 * min)).toEqual([])
    expect(rings).toHaveLength(1)
  })
})

describe('the net does not trust what it reads', () => {
  it('a mail, a state file or an ask file that cannot be read gets a line, once each', async () => {
    writeFileSync(file('desktop3', 'unread', 'garbled0-x'), '\u0000\u0000'); utimesSync(file('desktop3', 'unread', 'garbled0-x'), t0 / 1000, t0 / 1000)
    mkdirSync(file('desktop4', 'unread', 'folder00-x')); utimesSync(file('desktop4', 'unread', 'folder00-x'), t0 / 1000, t0 / 1000)
    for (const f of ['kov3.asks.json', 'kov2.json']) { writeFileSync(join(root, f), '{"state": "wor'); utimesSync(join(root, f), t0 / 1000, t0 / 1000) }
    const got = await lookAndType(t0 + 11 * min)
    expect(got).toHaveLength(4)
    expect(lines[0]).toMatch(/kov3\.asks\.json cannot be read/)
    expect(lines[0]).toMatch(/unreadable mail garbled/)
    expect(await look(t0 + 12 * min)).toEqual([])
  })
  it('a box that is no folder gets a line; its own broken memory makes it speak again, never fall silent', async () => {
    mkdirSync(join(mailRoot, 'desktop3'), { recursive: true }); writeFileSync(join(mailRoot, 'desktop3', 'unread'), 'x')
    mail('desktop2', 'report', 'kov2/round x')
    expect((await lookAndType(t0 + 11 * min)).map((s) => s.leg).sort()).toEqual(['mail', 'unreadable'])
    writeFileSync(join(root, 'stall.json'), '{"since"')
    expect(await look(t0 + 12 * min)).toHaveLength(2)
    type()
    expect(lines).toHaveLength(2)
    expect(Object.keys(JSON.parse(readFileSync(join(root, 'stall.json'), 'utf8')).chat)).toHaveLength(2)
  })
})
