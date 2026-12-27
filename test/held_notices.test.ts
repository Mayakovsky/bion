import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { repoPath } from '../src/paths.js'
import { DROP_AFTER_MS, FAULT_AFTER_MS, adoptUnnoticed, delivered, faultBlocked, faultUndelivered, heldNotices, hold, redeliver, type Held } from '../src/notify/delivery.js'
import { PushRefused } from '../src/notify/push.js'
import { tick } from '../src/daemon/daemon.js'
import { defaultSend } from '../src/daemon/wake.js'
import { markPushed } from '../src/notify/delivery.js'
import { drainOutbox, enqueueOutbox, query, withTransaction, type NotifyInput } from '../src/index.js'

// 24 Dec 2026: two reports sent behind a locked screen reached nobody's chat, and nothing said so.
let root = ''
const log = (): string => (existsSync(join(root, 'live-notify.log')) ? readFileSync(join(root, 'live-notify.log'), 'utf8') : '')
const notice = (over: Partial<Held> = {}): Held => {
  const id = randomUUID()
  return { id, from: 'kov3', to: 'desktop3', intent: 'report', line: `[kov3] mail ${id.slice(0, 8)} (report): private words`, at: new Date().toISOString(), pushKey: `notify:mail-undelivered:${id}`, ...over }
}
const locked = async () => ({ ok: false, output: 'LIVE-NOTIFY HELD: the screen is locked' })
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bion-held-')); process.env.BION_STATE_DIR = root; vi.spyOn(console, 'log').mockImplementation(() => {}) })
afterEach(() => { delete process.env.BION_STATE_DIR; vi.restoreAllMocks() })

describe('held notices', () => {
  it('locked for a while, then unlocked: kept through every try, said once, typed as one line, then gone', async () => {
    const a = notice({ at: '2026-12-25T01:32:00.000Z' }), b = notice({ at: '2026-12-25T01:38:00.000Z', intent: 'done' })
    hold(b); hold(a)
    const now = Date.parse('2026-12-25T01:40:00Z')
    for (let i = 0; i < 5; i++) expect(await redeliver(locked, undefined, now + i * 45_000)).toBe(0)
    expect(heldNotices().map((h) => h.id)).toEqual([a.id, b.id])
    expect(log().match(/still waiting/g)).toHaveLength(1)
    const typed: string[] = []
    const open = async (t: string) => { typed.push(t); return { ok: true, output: 'live-notify sent (attempt 1)' } }
    expect(await redeliver(open, undefined, now + 600_000)).toBe(2)
    expect(typed).toHaveLength(1)
    expect(typed[0]).toContain(a.line)
    expect(typed[0]).toContain(b.line)
    expect(heldNotices()).toEqual([])
    expect(await redeliver(open, undefined, now + 700_000)).toBe(0)
    expect(typed).toHaveLength(1)
  })

  it('pushed, but the chat box holds a draft: after 2 minutes the phone is told once, until all is typed; a lock never rings', async () => {
    const t0 = Date.now(), min = 60_000, sent: NotifyInput[] = []
    const send = async (i: NotifyInput) => { sent.push(i); return { sent: true, dryRun: false, status: 200 } }
    const draft = async () => ({ ok: false, output: 'live-notify attempt 1/1 failed: prompt box has text in it (Forces typing?)\nLIVE-NOTIFY FAILED after 1 attempts' })
    const pushed = { at: new Date(t0).toISOString(), status: 200, by: 'outbox' as const }
    hold(notice({ pushed }))
    await redeliver(locked, undefined, t0)
    expect(await faultBlocked(send, undefined, t0 + 60 * min)).toEqual([])
    await redeliver(draft, undefined, t0 + 60 * min)
    expect(await faultBlocked(send, undefined, t0 + 62 * min)).toEqual([])
    await redeliver(draft, undefined, t0 + 62 * min) // the clock runs from the first failure
    await expect(faultBlocked(async () => ({ sent: false, dryRun: false, status: 429 }), undefined, t0 + 63 * min)).rejects.toThrow(/429/)
    expect(await faultBlocked(send, undefined, t0 + 63 * min)).toHaveLength(1)
    hold(notice({ pushed })) // one more joins: same blockage, no second ring
    await redeliver(draft, undefined, t0 + 72 * min)
    expect(await faultBlocked(send, undefined, t0 + 90 * min)).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toMatch(/unsent text/)
    expect(JSON.stringify(sent)).not.toContain('private')
    expect(await redeliver(async () => ({ ok: true, output: 'sent' }), undefined, t0 + 91 * min)).toBe(2)
    hold(notice({ pushed }))
    await redeliver(draft, undefined, t0 + 92 * min)
    expect(await faultBlocked(send, undefined, t0 + 103 * min)).toHaveLength(1)
  })

  it('nobody proven at the PC (the app is closed or hides its page): the long fuse', async () => {
    const t0 = Date.now(), min = 60_000, send = async () => ({ sent: true, dryRun: false, status: 200 })
    hold(notice({ pushed: { at: new Date(t0).toISOString(), status: 200, by: 'outbox' } }))
    await redeliver(async () => ({ ok: false, output: 'live-notify attempt 1/1 failed: Claude window not found' }), undefined, t0)
    expect(await faultBlocked(send, undefined, t0 + 9 * min)).toEqual([])
    expect(await faultBlocked(send, undefined, t0 + 11 * min)).toHaveLength(1)
  })

  it('a notice its sender is still typing is left alone; a sender that died leaves it to the daemon; a crash of the typist loses nothing', async () => {
    const now = Date.now()
    hold(notice({ busyUntil: now + 60_000 }))
    const type = vi.fn(async () => { throw new Error('powershell gone') })
    await redeliver(type, undefined, now)
    expect(type).not.toHaveBeenCalled()
    await redeliver(type, undefined, now + 61_000)
    expect(type).toHaveBeenCalledTimes(1)
    expect(heldNotices()).toHaveLength(1)
  })

  it('neither leg through after 10 minutes: COMMS FAULT, tried until ntfy takes it, then quiet; ids only', async () => {
    const h = notice(), t0 = Date.parse(h.at)
    hold(h)
    const sent: NotifyInput[] = []
    let up = false
    const send = async (i: NotifyInput) => { if (!up) throw new TypeError('fetch failed'); sent.push(i); return { sent: true, dryRun: false, status: 200 } }
    expect(await faultUndelivered(send, undefined, t0 + FAULT_AFTER_MS - 1000)).toEqual([])
    for (let i = 1; i <= 3; i++) await expect(faultUndelivered(send, undefined, t0 + FAULT_AFTER_MS + i * 60_000)).rejects.toThrow()
    expect(log().match(/COMMS FAULT: neither/g)).toHaveLength(1)
    up = true
    expect(await faultUndelivered(send, undefined, t0 + FAULT_AFTER_MS + 300_000)).toHaveLength(1)
    expect(await faultUndelivered(send, undefined, t0 + FAULT_AFTER_MS + 360_000)).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toContain(h.id.slice(0, 8))
    expect(JSON.stringify(sent)).not.toContain('private')
    expect(heldNotices()[0]!.pushed?.by).toBe('fault') // the typed line is still owed
  })

  it('the daemon tick types what is held, and a slow screen does not hold up the tick', async () => {
    hold(notice())
    let finish = (): void => {}
    const typeHeld = vi.fn(() => new Promise<{ ok: boolean; output: string }>((r) => { finish = () => r({ ok: true, output: 'sent' }) }))
    const opts = { watchGit: false, watchTests: false, watchCI: false, heartbeatPath: join(root, 'hb.json'), typeHeld }
    await tick(1, opts)
    await tick(2, opts)
    expect(typeHeld).toHaveBeenCalledTimes(1)
    finish()
    await vi.waitFor(() => expect(heldNotices()).toEqual([]))
  })

  it('only a pushed notice is ever dropped for age', async () => {
    const old = new Date(Date.now() - DROP_AFTER_MS - 60_000).toISOString()
    const keep = notice({ at: old })
    hold(keep); hold(notice({ at: old, pushed: { at: old, by: 'outbox' } }))
    await redeliver(locked)
    expect(heldNotices().map((h) => h.id)).toEqual([keep.id])
    delivered(keep.id)
  })
})

describe('the backstop starts from the mailbox, whatever the cause', () => {
  const t0 = Date.now(), late = t0 + FAULT_AFTER_MS + 60_000
  const box = (): string => join(root, 'mail', 'desktop3', 'unread')
  const packet = (intent: string, by: string | null, at = t0 + 1000): string => {
    const f = `${randomUUID()}.md`
    mkdirSync(box(), { recursive: true })
    writeFileSync(join(box(), f), `@intent ${intent}\n${by ? `@field sent-by=${by}\n` : ''}@note private words\n`)
    utimesSync(join(box(), f), at / 1000, at / 1000)
    return f
  }
  const scan = (now: number) => adoptUnnoticed(['desktop3', 'desktop4'], { mailRoot: join(root, 'mail'), now })
  const pushes: NotifyInput[] = []
  const send = async (i: NotifyInput) => { pushes.push(i); return { sent: true, dryRun: false, status: 200 } }
  beforeEach(() => { pushes.length = 0 })

  it('a sender cut off before it left any notice: silent for 10 minutes, then one fault, and the typed line is owed', async () => {
    scan(t0)
    const f = packet('report', 'kov3/round abc')
    expect(scan(t0 + FAULT_AFTER_MS - 1000)).toEqual([])
    expect(scan(late)).toHaveLength(1)
    expect(await faultUndelivered(send, undefined, late)).toHaveLength(1)
    expect(scan(late + 60_000)).toEqual([])
    expect(await faultUndelivered(send, undefined, late + 60_000)).toEqual([])
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.message).toContain(f.slice(0, 8))
    expect(JSON.stringify(pushes)).not.toContain('private')
    const typed: string[] = []
    await redeliver(async (t) => { typed.push(t); return { ok: true, output: 'sent' } }, undefined, late)
    expect(typed[0]).toContain('private words')
    expect(scan(late + 120_000)).toEqual([]) // delivered: never again
  })

  it('no fault for mail that was announced, read, older than the backstop, or a status, from anyone', () => {
    packet('report', 'kov3/round old', t0 - 60_000)
    scan(t0)
    const told = packet('report', 'kov3/round abc'), read = packet('done', 'kov3/round abc')
    hold(notice({ packet: told })); delivered(heldNotices()[0]!.id)
    mkdirSync(join(root, 'mail', 'desktop3', 'read')); renameSync(join(box(), read), join(root, 'mail', 'desktop3', 'read', read))
    packet('status', 'kov3/round abc'); packet('status', 'kov3/daemon'); packet('status', null)
    expect(scan(late)).toEqual([])
    const loud = [packet('blocked', 'kov3/daemon'), packet('question', null), packet('no-such-intent', 'kov3/daemon')]
    expect(scan(late).map((h) => h.packet).sort()).toEqual(loud.sort())
  })

  it('the daemon\'s mail is judged by what it says: a phone answer is typed like any report, its own push is the second leg; a restart note stays silent', async () => {
    process.env.BION_MAIL_ROOT = join(root, 'mail')
    try {
      await defaultSend('kov3', 'status', 'Daemon restarted.', { result: 'x' })
      await expect(defaultSend('kov3', 'daemon-news', 'x', { result: 'x' })).rejects.toThrow(/REFUSED.*"daemon-news"/)
      expect(heldNotices()).toEqual([])
      scan(t0)
      await defaultSend('kov3', 'report', 'Phone answer to ask-1: done. See result.', { outcome: 'done' }, 'approval:done:m1')
      expect(heldNotices()).toHaveLength(1)
      markPushed('approval:done:m1', 200)
      await redeliver(locked) // behind a lock it waits, and rings no fault
      expect(await faultUndelivered(send, undefined, Date.now() + 2 * FAULT_AFTER_MS)).toEqual([])
      const typed: string[] = []
      expect(await redeliver(async (t) => { typed.push(t); return { ok: true, output: 'sent' } })).toBe(1)
      expect(typed[0]).toMatch(/^\[kov3\/daemon\] mail \w{8} \(report\): Phone answer to ask-1: done/)
      expect(heldNotices()).toEqual([])
      expect(scan(Date.now() + 2 * FAULT_AFTER_MS)).toEqual([]) // one silent, one told
      const f = packet('report', 'kov3/daemon') // the daemon died between mail and notice
      expect(scan(late).map((h) => h.packet)).toEqual([f])
    } finally { delete process.env.BION_MAIL_ROOT }
  })

  it('a held notice nobody can read faults once', async () => {
    mkdirSync(join(root, 'held-notices'), { recursive: true })
    writeFileSync(join(root, 'held-notices', 'feedbeef-1.json'), '{"id": "feed')
    await faultUndelivered(send, undefined, Date.now())
    expect(pushes).toEqual([])
    await faultUndelivered(send, undefined, Date.now() + FAULT_AFTER_MS + 1000)
    await faultUndelivered(send, undefined, Date.now() + FAULT_AFTER_MS + 61_000)
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.message).toContain('feedbeef')
    expect(readdirSync(join(root, 'held-notices'))).toEqual(['feedbeef-1.json.broken'])
  })
})

describe('the push leg says what became of it', () => {
  const queue = async (h: Held) => withTransaction((c) => enqueueOutbox({ kind: 'notify', dedupKey: h.pushKey, payload: { title: `T ${h.id}`, message: 'm', priority: 4, tags: ['bion'] } }, c))
  const row = async (h: Held) => (await query<{ status: string }>(`SELECT status FROM outbox WHERE dedup_key = $1`, [h.pushKey])).rows[0]!.status
  const about = (h: Held) => log().split('\n').filter((l) => l.includes(h.id))

  it('refused (403) is not done: kept, logged once, holds up no other push; accepted: logged with its status and marked on the notice', async () => {
    const bad = notice(), good = notice()
    hold(bad); hold(good); await queue(bad); await queue(good)
    let fixed = false
    const notify = async (i: NotifyInput) => (i.title.includes(bad.id) && !fixed ? { sent: false, dryRun: false, status: 403 } : { sent: true, dryRun: false, status: 200 })
    for (let i = 0; i < 3; i++) await expect(drainOutbox({ notify })).rejects.toBeInstanceOf(PushRefused)
    expect([await row(bad), await row(good)]).toEqual(['pending', 'done'])
    expect(about(bad)).toHaveLength(1)
    expect(about(bad)[0]).toMatch(/refused by ntfy \(403\), kept for retry/)
    expect(about(good)[0]).toMatch(/sent \(200\)/)
    expect(heldNotices().find((h) => h.id === good.id)!.pushed?.status).toBe(200)
    expect(heldNotices().find((h) => h.id === bad.id)!.pushed).toBeUndefined()
    fixed = true
    await drainOutbox({ notify })
    expect(await row(bad)).toBe('done')
    expect(about(bad)[1]).toMatch(/sent \(200\)/)
  })
})

describe.runIf(process.platform === 'win32')('live-notify.ps1', () => {
  it('behind a locked screen it says so at once and exits 4, typing nothing', () => {
    const t0 = Date.now()
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', repoPath('scripts', 'live-notify.ps1'), '-Text', '[test] never typed', '-Log', join(root, 'live-notify.log'), '-InputDesktop', 'Winlogon'], { encoding: 'utf8' })
    expect(r.stdout).toMatch(/LIVE-NOTIFY HELD.*Winlogon.*never typed/)
    expect(r.status).toBe(4)
    expect(r.stdout).toMatch(/the screen is locked/)
    expect(log()).toMatch(/LIVE-NOTIFY HELD/)
    expect(Date.now() - t0).toBeLessThan(20_000)
  })

  it('a draft is abandoned after 30 unchanged minutes, never sooner; any change starts the clock again; no word of it is kept on disk', () => {
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`, state = join(root, 'chat-draft.json')
    const ps = (body: string): string[] => {
      const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference='Stop'; . ${q(repoPath('scripts', 'draft-rule.ps1'))}; ${body}`], { encoding: 'utf8' })
      expect(r.stderr).toBe('')
      return r.stdout.trim().split(/\r?\n/)
    }
    const at = (min: number, text: string) => `[bool](Get-AbandonedSince ${q(state)} ${q(text)} ([datetime]'2026-12-26T12:00:00Z').AddMinutes(${min}))`
    expect(ps([at(0, 've'), at(29.9, 've'), at(30, 've'), at(31, 've '), at(60, 've '), at(61, 've '), at(62, 'Ve '), at(5, 'Ve '), at(34, 'Ve '), at(35, 'Ve ')].join('; ')))
      .toEqual(['False', 'False', 'True', 'False', 'False', 'True', 'False', 'False', 'False', 'True'])
    expect(ps(`${at(0, 'private words')}; [bool](Get-AbandonedSince '' 'x' (Get-Date))`)).toEqual(['False', 'False'])
    expect(readFileSync(state, 'utf8')).not.toContain('private')
    writeFileSync(state, '{broken')
    expect(ps(`${at(90, 've')}; ${at(120, 've')}`)).toEqual(['False', 'True'])
    // what may be sent: the marker, the whole draft, the line; a letter missing, changed or typed in between is not it
    const box = (d: string) => `($DraftMarker + "${d}\`n\`n" + '[kov3] a line')`
    expect(ps(`Test-DraftCarried ${box('ve')} 've' '[kov3] a line'; Test-DraftCarried ${box('v')} 've' '[kov3] a line'; Test-DraftCarried ${box('Ve')} 've' '[kov3] a line'; Test-DraftCarried ${box('ve x')} 've' '[kov3] a line'`)).toEqual(['True', 'False', 'False', 'False'])
    expect(ps(`Test-DraftReady ${box('ve')} '[kov3] a line'; Test-DraftReady ${box('ve')} '[kov3] another'; Test-DraftReady 've [kov3] a line' '[kov3] a line'`)).toEqual(['True', 'False', 'False'])
  })

  it('waits behind a screensaver only when it asks for a sign-in; a plain one is to be ended', () => {
    const run = (secure: string) => spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', repoPath('scripts', 'live-notify.ps1'), '-Text', '[test] never typed', '-InputDesktop', 'Screen-saver'], { encoding: 'utf8', env: { ...process.env, BION_TEST_SAVER_SECURE: secure } })
    const signIn = run('1'), plain = run('0')
    expect(signIn.stdout).toMatch(/HELD: a screensaver with sign-in runs/)
    expect(plain.stdout).toMatch(/HELD: the screensaver did not end/) // the pretended one cannot end: it got as far as trying
    expect([signIn.status, plain.status]).toEqual([4, 4])
  })
})
