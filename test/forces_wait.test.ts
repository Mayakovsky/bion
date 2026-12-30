import { beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sendMail } from '../src/cli/mail.js'
import { forcesWaitError, readDeadline } from '../src/comms/forcesWait.js'
import type { NotifyInput } from '../src/notify/ntfy.js'
import { delivered, heldNotices } from '../src/notify/delivery.js'
import { faultForces, faultStalled } from '../src/notify/stall.js'

// 29 Dec 2026: the alarm said "kov3 waits on desktop3" while the command already lay with Forces (Desk mail c8726e45).
const min = 60_000, NEED = 'e99490c6-0000-4000-8000-000000000000'
let root = '', mailRoot = '', t0 = 0, n = 0, rings: NotifyInput[] = [], lines: string[] = []
const ok = async (i: NotifyInput) => { rings.push(i); return { sent: true, dryRun: false, status: 200 } }
/** One run of the checker, in its order, and the daemon typing what it left for the Desk chat. */
const check = async (at: number, how: Parameters<typeof faultForces>[0] = ok) => {
  const stalled = await faultStalled(how, { root, mailRoot, now: at }), forces = await faultForces(how, { root, mailRoot, now: at })
  for (const h of heldNotices(root)) { lines.push(h.line); delivered(h.id, root) }
  return { stalled, forces }
}
const mail = (to: string, intent: string, fields: Record<string, string>, note: string, at: number, id = `${(++n).toString(16).padStart(8, 'a')}-test`): string => {
  const dir = join(mailRoot, to, 'read'), p = join(dir, `${id}.md`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(p, [`@intent ${intent}`, ...Object.entries(fields).map(([k, v]) => `@field ${k}=${v}`), `@note ${note}`, ''].join('\n'))
  utimesSync(p, at / 1000, at / 1000)
  return id
}
const need = (at = t0, id = NEED, note = 'Run the elevated command.'): string => mail('desktop3', 'need', { 'sent-by': 'kov3/round x' }, note, at, id)
const ack = (at: number, fields: Record<string, string> = {}): string => mail('kov3', 'answer', { 'waits-on': 'forces', re: 'e99490c6 - relayed', ...fields }, 'Relayed.', at)
const iso = (at: number): string => new Date(at).toISOString()

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bion-forces-')); mailRoot = join(root, 'mail'); rings = []; lines = []
  t0 = Math.floor(Date.now() / 1000) * 1000 - 60 * min
  writeFileSync(join(root, 'stall.json'), JSON.stringify({ since: iso(t0 - min), rung: [] }))
  writeFileSync(join(root, 'kov3.json'), JSON.stringify({ agent: 'kov3', state: 'idle' }))
})

describe('a need the Desk has relayed waits on Forces', () => {
  it('no ack: the Desk is the one who is waited on; the ack without a deadline: one line that names it, then silence', async () => {
    need()
    expect((await check(t0 + 11 * min)).stalled).toHaveLength(1)
    expect(lines[0]).toMatch(/STALL: kov3 waits on desktop3 for 11 min: need e99490c6/)
    ack(t0 + 12 * min)
    expect((await check(t0 + 13 * min)).forces).toHaveLength(1)
    expect(rings[0]).toMatchObject({ title: 'Bion: waits on Forces', priority: 3 })
    expect(rings[0]!.message).toMatch(/^kov3 waits on Forces: need e99490c6: Run the elevated command\. No deadline\./)
    for (const m of [14, 30, 600, 6000]) await check(t0 + m * min)
    expect(rings).toHaveLength(1)
  })
  it('acked in time it never rings as a Desk stall; with a deadline it rings once more, an hour before', async () => {
    need(); ack(t0 + 5 * min, { deadline: iso(t0 + 600 * min) })
    for (const m of [6, 11, 60, 539]) await check(t0 + m * min)
    expect(rings.map((r) => r.title)).toEqual(['Bion: waits on Forces'])
    expect(lines).toEqual([])
    expect(rings[0]!.message).toMatch(/Deadline \w+,? \d+ \w+,? \d\d:\d\d\./)
    for (const m of [540, 541, 599, 700]) await check(t0 + m * min)
    expect(rings).toHaveLength(2)
    expect(rings[1]).toMatchObject({ title: 'Bion: waits on Forces, deadline near', priority: 5 })
    expect(rings[1]!.message).toContain('in 60 min')
  })
  it('a short deadline rings halfway; one missed while the PC was off rings once, as passed; one past at the ack never', async () => {
    need(); ack(t0 + min, { deadline: iso(t0 + 39 * min) })
    await check(t0 + 2 * min); await check(t0 + 19 * min)
    expect(rings).toHaveLength(1)
    await check(t0 + 20 * min)
    expect(rings).toHaveLength(2)
    ack(t0 + 21 * min, { deadline: iso(t0 + 300 * min) }) // a new deadline is news
    await check(t0 + 400 * min); await check(t0 + 401 * min)
    expect(rings).toHaveLength(3)
    expect(rings[2]!.message).toContain('The deadline has passed')
    ack(t0 + 410 * min, { deadline: iso(t0 + 405 * min) })
    await check(t0 + 411 * min); await check(t0 + 500 * min)
    expect(rings.map((r) => r.priority)).toEqual([3, 5, 5, 3])
  })
  it('over once the Desk answers without waits-on or the Kov reports with the same re: no reminder; a question about it does not end it', async () => {
    for (const end of [() => mail('kov3', 'answer', { re: 'e99490c6' }, 'Done.', t0 + 9 * min), () => mail('desktop3', 'done', { re: 'e99490c6', 'sent-by': 'kov3/round y' }, 'Done.', t0 + 9 * min)]) {
      rings = []; mailRoot = join(root, `m${++n}`)
      need(); ack(t0 + min, { deadline: iso(t0 + 300 * min) })
      await check(t0 + 2 * min)
      mail('desktop3', 'question', { re: 'e99490c6', 'sent-by': 'kov3/round y' }, 'Still?', t0 + 5 * min)
      mail('kov3', 'answer', {}, 'Yes.', t0 + 6 * min)
      expect((await check(t0 + 7 * min)).forces).toEqual([])
      end()
      await check(t0 + 295 * min)
      expect(rings.filter((r) => r.title.includes('Forces'))).toHaveLength(1)
    }
  })
  it('a stall of the Desk that rings meanwhile says what lies with Forces, a relayed need and an open tap', async () => {
    need(); ack(t0 + min)
    await check(t0 + 2 * min)
    writeFileSync(join(root, 'kov3.asks.json'), JSON.stringify([{ id: 'ask-111111', status: 'open', phone: 'offered' }, { id: 'ask-222222', status: 'done', phone: 'offered' }]))
    need(t0 + 5 * min, 'bbbbbbbb-test', 'Another one.')
    await check(t0 + 16 * min)
    const both = /kov3 waits on desktop3 for \d+ min: need bbbbbbbb\.\sOn Forces, not on the Desk: kov3 for e99490c6; kov3 for a YES or NO on ask-111111\.\s/
    expect(lines[0]).toMatch(both)
    await check(t0 + 17 * min); await check(t0 + 28 * min)
    expect(rings[1]!.message).toMatch(both)
  })
  it('ntfy refuses: tried again, reminder too; a broken memory rings again', async () => {
    need(); ack(t0 + min, { deadline: iso(t0 + 300 * min) })
    const no = async () => ({ sent: false, dryRun: false, status: 429 })
    await expect(check(t0 + 2 * min, no)).rejects.toThrow(/429/)
    expect((await check(t0 + 3 * min)).forces).toHaveLength(1)
    await expect(check(t0 + 241 * min, no)).rejects.toThrow(/429/)
    expect((await check(t0 + 242 * min)).forces).toHaveLength(1)
    writeFileSync(join(root, 'stall.json'), '{"since"')
    expect((await check(t0 + 243 * min)).forces).toHaveLength(1)
    expect((await check(t0 + 244 * min)).forces).toEqual([])
  })
  it('an ack that names no known mail says what it says itself; an unreadable deadline is said, not dropped; no link, address or key goes out', async () => {
    mail('kov3', 'answer', { 'waits-on': 'Forces', deadline: 'before ten tomorrow' }, 'Relayed: see https://x.test/secret, a@b.test, abcdefghijklmnopqrstuvwxyz0123', t0)
    await check(t0 + min)
    expect(rings[0]!.message).toMatch(/kov3 waits on Forces: see mail \w{8}: Relayed: see \(link\) \(address\) abcd\.\.\./)
    expect(rings[0]!.message).toContain('as the Desk wrote it: before ten tomorrow. No reminder')
  })
})

describe('the fields', () => {
  it('reads the deadline forms and nothing else', () => {
    const from = new Date(2026, 11, 29, 20, 0).getTime()
    expect(readDeadline('10:00', from)).toBe(new Date(2026, 11, 30, 10, 0).getTime())
    expect(readDeadline('21:30', from)).toBe(new Date(2026, 11, 29, 21, 30).getTime())
    expect(readDeadline('2026-12-30 10:00', from)).toBe(new Date(2026, 11, 30, 10, 0).getTime())
    expect(readDeadline('2026-12-30T15:00Z', from)).toBe(Date.UTC(2026, 11, 30, 15))
    for (const none of [undefined, '', 'none']) expect(readDeadline(none, from)).toBeNull()
    for (const bad of ['tomorrow', '25:00', '2026-13-01 10:00', '10:00 Eastern', '2026-12-30']) expect(readDeadline(bad, from)).toBeUndefined()
  })
  it('a Desk mail that would not do what it says is refused before anything is written; a good one goes', async () => {
    expect(forcesWaitError({})).toBeNull()
    const send = (fields: Record<string, string>) => sendMail({ from: 'desktop3', to: 'kov3', intent: 'answer', refs: [], fields: { ...fields, at: `${Date.now()}-${Math.random()}` }, note: 'Relayed.' }, { mailRoot })
    await expect(send({ 'waits-on': 'kov', re: 'e99490c6' })).rejects.toThrow(/one value: forces/)
    await expect(send({ 'waits-on': 'forces' })).rejects.toThrow(/re=<mail id/)
    await expect(send({ 'waits-on': 'forces', re: 'e99490c6', deadline: 'soon' })).rejects.toThrow(/YYYY-MM-DD HH:MM/)
    expect(() => readdirSync(mailRoot)).toThrow()
    await send({ 'waits-on': 'forces', re: 'e99490c6', deadline: '2026-12-30 10:00' })
    expect(readdirSync(join(mailRoot, 'kov3', 'unread'))).toHaveLength(1)
  })
})
