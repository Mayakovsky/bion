import { beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { faultBlocked, heldNotices, hold, redeliver } from '../src/notify/delivery.js'
import { checkerRan, guardDisk, stampChecker, watchChecker, type CheckerWatch } from '../src/notify/machine.js'
import type { NotifyInput } from '../src/notify/ntfy.js'
import { repoPath } from '../src/paths.js'

const min = 60_000, t0 = Date.parse('2026-12-27T08:00:00Z')
let root = '', rings: string[] = []
const send = async (i: NotifyInput) => { rings.push(i.title); return { sent: true, dryRun: false, status: 200 } }
const refuse = async () => ({ sent: false, dryRun: false, status: 429 })
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bion-machine-')); rings = [] })

describe('the daemon watches the checker', () => {
  /** Looks every 45 s, as the daemon ticks, from minute `a` to minute `b`. */
  const watch = async (w: CheckerWatch, a: number, b: number, running = false): Promise<void> => {
    for (let t = t0 + a * min; t <= t0 + b * min; t += 45_000) { if (running) stampChecker(root, t); await watchChecker(w, send, { root, now: t }) }
  }
  it('stopped: one ring after 5 minutes and two looks; back: one line, then ready to ring again', async () => {
    const w: CheckerWatch = {}
    await watch(w, 0, 10, true)
    await watch(w, 10.75, 14)
    expect(rings).toEqual([])
    await watch(w, 14.75, 60)
    expect(rings).toEqual(['Bion checker DOWN'])
    await watch({}, 60.75, 80) // a new daemon does not ring again for the same outage
    expect(rings).toHaveLength(1)
    await watch({}, 80.75, 82, true)
    expect(rings).toEqual(['Bion checker DOWN', 'Bion checker runs again'])
    await watch(w, 82.75, 92)
    expect(rings).toHaveLength(3)
  })
  it('after a night, or a sleep, the checker gets its 5 minutes first', async () => {
    stampChecker(root, t0 - 600 * min)
    const w: CheckerWatch = {}
    await watch(w, 0, 4)
    await watch(w, 200, 204)
    expect(rings).toEqual([])
    await watch(w, 204.75, 208)
    expect(rings).toHaveLength(1)
  })
  it('no stamp, a broken one or one from the future is no proof; a refused push is tried again', async () => {
    writeFileSync(join(root, 'checker-ran.txt'), 'garbage')
    expect(checkerRan(root)).toBe(0)
    stampChecker(root, t0 + 600 * min)
    const w: CheckerWatch = {}
    await watch(w, 0, 5)
    await watchChecker(w, refuse, { root, now: t0 + 5.75 * min })
    await expect(watchChecker(w, refuse, { root, now: t0 + 6.5 * min })).rejects.toThrow(/429/)
    expect(await watchChecker(w, send, { root, now: t0 + 7.25 * min })).toBe('rang')
  })
})

describe('the disk guard', () => {
  const look = (mb: number, how = send as Parameters<typeof guardDisk>[0]) => guardDisk(how, { root, now: t0, free: mb * 1024 * 1024 })
  it('rings once under 500 MB, and again only after there was clearly room', async () => {
    expect([await look(501), await look(499), await look(100), await look(600), await look(499)]).toEqual([false, true, false, false, false])
    expect([await look(800), await look(499)]).toEqual([false, true])
    expect(rings).toHaveLength(2)
  })
  it('a refused push is tried again; the real disk can be read', async () => {
    await expect(look(10, refuse)).rejects.toThrow(/429/)
    expect(await look(10)).toBe(true)
    await expect(guardDisk(send, { root })).resolves.toBeTypeOf('boolean')
  })
})

describe('the conversation pin', () => {
  it('another chat holds the line and rings after 2 minutes with the title it expects', async () => {
    process.env.BION_STATE_DIR = root
    try {
      const pushed: NotifyInput[] = [], keep = async (i: NotifyInput) => { pushed.push(i); return { sent: true, dryRun: false, status: 200 } }
      hold({ id: 'a1', from: 'kov3', to: 'desktop3', intent: 'report', line: '[kov3] private words', at: new Date(t0).toISOString(), pushKey: 'k', pushed: { at: new Date(t0).toISOString(), by: 'outbox' } })
      const wrong = async () => ({ ok: false, output: 'LIVE-NOTIFY WRONG CHAT: expected the conversation <<Our desk, 2>>, Desktop was NOT told: [kov3] private words' })
      await redeliver(wrong, undefined, t0); await redeliver(wrong, undefined, t0 + 2 * min)
      expect(await faultBlocked(keep, undefined, t0 + 2 * min)).toEqual([])
      expect(await faultBlocked(keep, undefined, t0 + 3 * min)).toHaveLength(1)
      expect(pushed[0]!.message).toContain('expected the conversation <<Our desk, 2>>')
      expect(pushed[0]!.message).not.toContain('private')
      expect(heldNotices()).toHaveLength(1)
    } finally { delete process.env.BION_STATE_DIR }
  })
  it.runIf(process.platform === 'win32')('takes the configured title only, whichever dash the app writes; none configured is a refusal', () => {
    const pin = join(root, 'chat-title.txt'), d = '$([char]0x2014)'
    writeFileSync(pin, 'Our desk - 2\r\n', 'utf8')
    const ask = (file: string, title: string): string => `[string](Test-ChatPin '${file}' "${title}")`
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${repoPath('scripts', 'chat-pin.ps1')}'; ` +
      [ask(pin, 'Our desk - 2 - Claude'), ask(pin, `Our desk - 2 ${d} Claude`), ask(pin, 'Our desk - Claude'), ask(pin, 'Claude'), ask('', 'Our desk - 2 - Claude'), ask(join(root, 'none.txt'), 'x - Claude')].map((c) => `'[' + ${c} + ']'`).join('; ')], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    const out = r.stdout.trim().split(/\r?\n/)
    expect(out.slice(0, 2)).toEqual(['[]', '[]'])
    expect(out.slice(2, 4)).toEqual(Array(2).fill('[expected the conversation <<Our desk - 2>>]'))
    expect(out.slice(4)).toEqual(Array(2).fill(expect.stringContaining('no conversation is configured')))
  })
  it.runIf(process.platform === 'win32')('an app that hides its page is nudged: resize first, focus only if that fails, and no box is no box', () => {
    const step = (name: string, opens: boolean): string => `@{ Name = '${name}'; Do = { $script:ran += '${name} '; ${opens ? '$script:open = $true' : ''} } }`
    const run = (a: string, b: string): string => `$script:ran = ''; $script:open = $false; $r = Invoke-PageWake { if ($script:open) { 'box' } } @(${a}, ${b}) 2 10; "$($script:ran)| $($r.By) | $($r.Box)"`
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference='Stop'; . '${repoPath('scripts', 'page-wake.ps1')}'; ` +
      [run(step('resize', true), step('focus', true)), run(step('resize', false), step('focus', true)), run(step('resize', false), step('focus', false)), run("@{ Name = 'bad'; Do = { throw 'x' } }", step('focus', true))].join('; ')], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(r.stdout.trim().split(/\r?\n/).map((l) => l.trim())).toEqual(['resize | resize | box', 'resize focus | focus, after resize | box', 'resize focus |  |', 'focus | focus | box'])
  })
  it.runIf(process.platform === 'win32')('a dark display is lit before anything else is tried; a lit one is left alone', () => {
    const names = (dark: string): string => `$s = Get-PageWakeSteps @{ Current = @{ NativeWindowHandle = 0 } } ${dark}; $s[0].Name`
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference='Stop'; . '${repoPath('scripts', 'page-wake.ps1')}'; ${names('$true')}; ${names('$false')}; [BionPage]::IsDark().GetType().Name`], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(r.stdout.trim().split(/\r?\n/)).toEqual(['the display, which was off', 'a resize', 'Boolean'])
  })
  it.runIf(process.platform === 'win32')('a covered window is uncovered before it is nudged, and only when nobody uses the PC; refusals are remarks', () => {
    const names = (away: string, cover: string): string => `((Get-PageWakeSteps @{ Current = @{ NativeWindowHandle = 0 } } $false ${away} ([IntPtr]${cover})) | ForEach-Object { $_.Name }) -join '; '`
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference='Stop'; . '${repoPath('scripts', 'page-wake.ps1')}'; ` +
      [names('$true', '1'), names('$false', '1'), names('$true', '0'),
        `$w = Invoke-PageWake { } @(@{ Name = 'a'; Do = { 'Windows refused it' } }, @{ Name = 'b'; Do = { $true } }, @{ Name = 'c'; Do = { throw 'x' } }) 1 10; "$($w.Box)|$($w.Notes -join ', ')"`].join('; ')], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(r.stdout.trim().split(/\r?\n/)).toEqual([expect.stringMatching(/^uncovering it \(it was behind .+\); a resize; the focus$/), 'a resize', 'a resize; the focus', '|Windows refused it, c failed: x'])
  })
})
