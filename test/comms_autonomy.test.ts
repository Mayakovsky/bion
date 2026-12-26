import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireLock, pool, query, readState } from '../src/index.js'
import { clearSleepFlag, patchState, setSleepFlag } from '../src/core/agentState.js'
import { isHeld, liveWakeRun, parkEnded, parkTask, parseUntil, patchWakeRecord, readWakeRecord, standingParks } from '../src/core/wakeRecord.js'
import { laneNews } from '../src/core/lane.js'
import { isPrimarySession } from '../src/cli/hookInput.js'
import {
  createWakeState, FULL_WAKE_AGENTS, fullWakeCommand, fullWakePrompt, missingFlags, wakeEnv, wakeFailure, wakeProfile, wakeTick,
  type WakeChild, type WakeOptions,
} from '../src/daemon/wake.js'
import { pushForces, pushLogLine, sendOrThrow } from '../src/notify/push.js'
import { undeliveredPush } from '../src/cli/mail.js'
import { env } from '../src/env.js'

// Comms autonomy (BION-COMMS-AUTONOMY-KOV3-DIRECTIVE.md, 21 Dec 2026)

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p))
const MIN = 60_000

function drop(mailRoot: string, agent: string): string {
  const d = join(mailRoot, agent, 'unread')
  mkdirSync(d, { recursive: true })
  const id = randomUUID()
  writeFileSync(join(d, `${id}.md`), '@intent directive\n@note do the thing\n')
  return id
}

function harness(profile: 'full' | 'narrow') {
  const stateRoot = tmp('bion-st-'), mailRoot = tmp('bion-mail-')
  const agent = `a-${randomUUID().slice(0, 6)}`
  const h = { stateRoot, mailRoot, agent, spawned: 0, sent: [] as string[], faults: [] as string[], pushes: [] as string[], child: { pid: process.pid, exitCode: 0 } as WakeChild }
  const opts: WakeOptions = {
    stateRoot, mailRoot, exec: pool(), agents: [agent], profileFor: () => profile,
    spawnWake: () => { h.spawned++; return h.child },
    sendPacket: async (_a, intent, note) => { h.sent.push(`${intent} ${note}`) },
    notify: async (l) => { h.faults.push(l) },
    push: async (t, m) => { h.pushes.push(`${t}: ${m}`) },
  }
  const state = (s: string, minsAgo: number, extra: object = {}) => {
    const at = new Date(Date.now() - minsAgo * MIN).toISOString()
    patchState(agent, { state: s as any, since: at, ts: at, session_id: 'interactive-1', cwd: stateRoot, session_cwd: stateRoot, ...extra }, stateRoot)
  }
  const tick = async (ws: ReturnType<typeof createWakeState>, plusMin: number, o: Partial<WakeOptions> = {}) =>
    (await wakeTick(ws, { ...opts, ...o }, Date.now() + plusMin * MIN)).at(-1)!
  return Object.assign(h, { opts, state, tick })
}

describe('wake profiles (Part A)', () => {
  it('every Kov is full, no Desktop is; BION_WAKE_FULL=off turns them all back', () => {
    const kovs = ['kov', 'kov2', 'kov3', 'kov4']
    expect(kovs.map((a) => wakeProfile(a, {}))).toEqual(['full', 'full', 'full', 'full'])
    expect(kovs.map((a) => wakeProfile(a, { BION_WAKE_FULL: 'off' }))).toEqual(['narrow', 'narrow', 'narrow', 'narrow'])
    expect(['desktop', 'desktop2', 'desktop3', 'desktop4'].map((a) => wakeProfile(a, {}))).toEqual(['narrow', 'narrow', 'narrow', 'narrow'])
  })

  it('each Kov has the same rails, and his own home, folders, desk and identity', () => {
    const args = (a: string) => fullWakeCommand(a, 'sid', {}, 'C:/dev')
    const rails = (a: string) => { const x = args(a).args; return [x.includes('--resume'), x[x.indexOf('--permission-mode') + 1], x.slice(x.indexOf('--allowedTools'))] }
    expect(rails('kov')).toEqual(rails('kov3'))
    expect(rails('kov2')).toEqual(rails('kov3'))
    expect(rails('kov4')).toEqual(rails('kov3'))
    const place = (a: string) => { const w = args(a); return [w.cwd, ...w.args.slice(w.args.indexOf('--add-dir') + 1, w.args.indexOf('--allowedTools'))] }
    expect(place('kov')).toEqual(['emanate', 'kov', 'bion'].map((d) => join('C:/dev', d)))
    expect(place('kov4')).toEqual(['kov4', 'emote-suite', 'bion'].map((d) => join('C:/dev', d)))
    expect(place('kov2')).toEqual(['kov2', 'emanate', 'bion'].map((d) => join('C:/dev', d)))
    expect(['kov', 'kov2', 'kov3', 'kov4'].map((a) => FULL_WAKE_AGENTS[a]!.consoleTask)).toEqual(['BionConsole-kov', 'BionConsole-kov2', undefined, 'BionConsole-kov4']) // kov3's stands
    expect(fullWakePrompt('kov')).toMatch(/You are kov,.*Ghostcode.*kov\/CLAUDE\.md.*Kov2's lane.*--as kov`.*--to desktop --intent/s)
    expect(fullWakePrompt('kov4')).toMatch(/You are kov4,.*Read CLAUDE\.md.*--as kov4`.*--to desktop4 --intent/s)
    expect(fullWakePrompt('kov2')).toMatch(/You are kov2,.*Read CLAUDE\.md.*--as kov2`.*--to desktop2 --intent/s)
  })

  it('a sleep flag is absolute for a full agent: no wake and no fault for mail, a task or a dead session, also when set at the last moment', async () => {
    const h = harness('full')
    h.state('working', 3 * 24 * 60); drop(h.mailRoot, h.agent)
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'in_progress')`, [`t-${randomUUID().slice(0, 8)}`, h.agent])
    setSleepFlag(h.agent, 'test', h.stateRoot)
    const ws = createWakeState()
    for (let m = 0; m <= 24 * 60; m += 60) expect((await h.tick(ws, m)).why).toBe('sleep flag')
    clearSleepFlag(h.agent, h.stateRoot)
    const late = { preflight: async () => { setSleepFlag(h.agent, 'test', h.stateRoot); return null } }
    expect((await h.tick(ws, 1441, late)).why).toBe('sleep flag')
    expect([h.spawned, h.faults, h.pushes]).toEqual([0, [], []])
    clearSleepFlag(h.agent, h.stateRoot)
    expect((await h.tick(ws, 1442)).action).toBe('woke')
  })

  it('work held by a narrow wake is tried once by a full one, then held; a session\'s own defer still holds', async () => {
    const h = harness('full'); h.state('waiting', 12)
    const hold = { ids: [drop(h.mailRoot, h.agent)], task: null, at: '', by: 'daemon' as const, why: 'a wake left it as it was' }
    patchWakeRecord(h.agent, { hold }, h.stateRoot)
    const ws = createWakeState()
    expect((await h.tick(ws, 0, { profileFor: () => 'narrow' })).why).toMatch(/^held/)
    expect((await h.tick(ws, 0)).action).toBe('woke')
    expect((await h.tick(ws, 20)).why).toMatch(/^held/)
    patchWakeRecord(h.agent, { hold: { ...hold, by: 'session' } }, h.stateRoot)
    expect((await h.tick(ws, 40)).why).toMatch(/^held/)
    expect(h.spawned).toBe(1)
  })

  it('a full wake is a fresh session with the dev toolset, never bypass, push denied, in its home folder', () => {
    const w = fullWakeCommand('kov3', 'sid-1', {}, 'C:/dev')
    expect(w.cwd).toBe(join('C:/dev', 'kov3'))
    expect(w.args).not.toContain('--resume')
    expect(w.args.join(' ')).not.toMatch(/bypass|dangerously/)
    expect(w.args[w.args.indexOf('--session-id') + 1]).toBe('sid-1')
    const list = (flag: string) => { const i = w.args.indexOf(flag) + 1; const j = w.args.findIndex((a, k) => k >= i && a.startsWith('--')); return w.args.slice(i, j < 0 ? undefined : j) }
    expect(list('--add-dir')).toEqual([join('C:/dev', 'Northing'), join('C:/dev', 'bion')])
    expect(list('--allowedTools')).toEqual(['Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'Glob', 'Grep'])
    expect(list('--disallowedTools')).toContain('Bash(git push:*)')
    expect(fullWakePrompt('kov3')).toMatch(/bion lane push kov3.*You may not push in any other way/)
    expect(fullWakePrompt('kov2')).not.toMatch(/lane push/)
    expect(fullWakePrompt('kov3')).toMatch(/stop time or hold.*--to desktop3.*Never restart the BionDaemon/s)
  })

  it('a full wake\'s hooks act for the agent; an ordinary -p session\'s do not, and a narrow wake never inherits the mark', () => {
    expect(isPrimarySession({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toBe(false)
    expect(isPrimarySession({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', BION_WAKE: 'full' })).toBe(true)
    expect(wakeEnv('kov3', { PATH: 'p' }, 'full')).toEqual({ PATH: 'p', BION_AGENT: 'kov3', BION_WAKE: 'full' })
    expect(wakeEnv('kov2', { PATH: 'p', BION_WAKE: 'full' })).toEqual({ PATH: 'p', BION_AGENT: 'kov2' })
  })

  it('a running full wake is never woken again or capped, however long, also after a daemon restart; its end marks the agent down', async () => {
    const h = harness('full')
    h.state('idle', 12)
    const id = drop(h.mailRoot, h.agent)
    h.child = { pid: process.pid, exitCode: null, wakeSession: 'wake-1' }
    const ws = createWakeState()
    expect((await h.tick(ws, 0)).action).toBe('woke')
    for (const m of [30, 120, 300]) expect((await h.tick(ws, m)).why).toBe('a wake is still running')
    expect((await h.tick(createWakeState(), 200)).why).toMatch(/before the daemon restarted/) // the pid on record is alive
    expect(h.spawned).toBe(1)
    patchState(h.agent, { state: 'working', session_id: 'wake-1' }, h.stateRoot)
    ;(h.child as any).exitCode = 0
    writeFileSync(join(h.mailRoot, h.agent, 'unread', `${id}.md`), '') // unchanged set: held below
    await h.tick(ws, 301)
    expect(readState(h.agent, h.stateRoot)!.state).toBe('down')
    expect(readWakeRecord(h.agent, h.stateRoot).run).toBeUndefined()
  })

  it('an opened but unused terminal (up) does not keep a full agent from its mail; one at a permission question does, and faults', async () => {
    const a = harness('full')
    a.state('up', 12); drop(a.mailRoot, a.agent)
    expect((await a.tick(createWakeState(), 0)).action).toBe('woke')
    const b = harness('full')
    b.state('waiting', 12, { why: 'permission_prompt: Bash' }); drop(b.mailRoot, b.agent)
    expect((await b.tick(createWakeState(), 0)).why).toMatch(/permission question/)
    expect(b.spawned).toBe(0)
    expect(b.faults[0]).toMatch(/stopped at a permission question/)
  })

  it('a session that died while working is woken (full) or only faulted (narrow) once no hook has written for 90 min', async () => {
    const f = harness('full'); f.state('working', 95); drop(f.mailRoot, f.agent)
    expect((await f.tick(createWakeState(), 0)).action).toBe('woke')
    const n = harness('narrow'); n.state('working', 95); drop(n.mailRoot, n.agent)
    expect((await n.tick(createWakeState(), 0)).action).toBe('skip')
    expect(n.faults[0]).toMatch(/session silent/)
    const live = harness('full'); live.state('working', 80); drop(live.mailRoot, live.agent)
    expect((await live.tick(createWakeState(), 0)).action).toBe('skip')
  })

  it('ordinary mail to a full agent raises no fault or push: the wake handles it', async () => {
    const h = harness('full'); h.state('idle', 7); drop(h.mailRoot, h.agent)
    await h.tick(createWakeState(), 0)
    expect([h.faults, h.pushes, h.spawned]).toEqual([[], [], 1])
  })
})

describe('no futile wakes (Part B)', () => {
  it('a wake that leaves the same mail is not repeated: one wake, one FAULT, one push over a day; new mail wakes again', async () => {
    for (const profile of ['narrow', 'full'] as const) {
      const h = harness(profile)
      h.state('idle', 12); drop(h.mailRoot, h.agent)
      const ws = createWakeState()
      for (let m = 0; m <= 24 * 60; m += 20) await h.tick(ws, m)
      expect([profile, h.spawned, h.faults.length, h.pushes.length]).toEqual([profile, 1, 1, 1])
      expect((await h.tick(createWakeState(), 1500)).why).toMatch(/^held/) // a daemon restart keeps the hold
      drop(h.mailRoot, h.agent)
      expect((await h.tick(ws, 1501)).action).toBe('woke')
    }
  })

  it('an open task with an empty mailbox is also held after one wake', async () => {
    const h = harness('narrow'); h.state('idle', 12)
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'claimed')`, [`t-${randomUUID().slice(0, 8)}`, h.agent])
    const ws = createWakeState()
    for (let m = 0; m <= 180; m += 1) await h.tick(ws, m)
    expect(h.spawned).toBe(1)
    expect((await query(`SELECT status FROM tasks WHERE owner = $1`, [h.agent])).rows[0]!.status).toBe('claimed') // nothing parked it
  })

  it('isHeld: fewer packets stay held; a new packet or another task ends it', () => {
    const hold = { ids: ['a', 'b'], task: 't1', at: '', by: 'session' as const, why: '' }
    expect([isHeld(hold, ['a'], null), isHeld(hold, ['a', 'b'], 't1'), isHeld(hold, ['a', 'c'], null), isHeld(hold, ['a'], 't2'), isHeld(undefined, [], null)]).toEqual([true, true, false, false, false])
  })
})

describe('parked tasks (Desktop, msg 13e8bdfe)', () => {
  const openTask = async (agent: string) => {
    const id = `t-${randomUUID().slice(0, 8)}`
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'in_progress')`, [id, agent])
    return id
  }

  it("today's churn: a round that read its mail and parked its two tasks until 22:50 is not woken until then, with no FAULT; then once", async () => {
    const h = harness('full'); h.state('idle', 12)
    const r8 = await openTask(h.agent), r9 = await openTask(h.agent)
    const until = new Date(Date.now() + 7 * 60 * MIN)
    for (const t of [r8, r9]) parkTask(h.agent, t, { until, why: 'run line after the 22:50 fetch', ids: [] }, h.stateRoot)
    patchWakeRecord(h.agent, { hold: { ids: [], task: r9, at: '', by: 'daemon', profile: 'full', why: 'a wake left it as it was' } }, h.stateRoot)
    const ws = createWakeState()
    for (let m = 0; m < 7 * 60; m += 5) expect((await h.tick(ws, m)).why).toBe('nothing pending')
    expect([h.spawned, h.faults, h.pushes]).toEqual([0, [], []])
    expect((await h.tick(ws, 7 * 60 + 1)).action).toBe('woke') // the hold on r9 does not swallow the park's end
    expect(h.spawned).toBe(1)
    expect(readWakeRecord(h.agent, h.stateRoot).parked).toBeUndefined()
  })

  it('new mail ends a park; mail already in the box when it was parked does not; no --until means until mail', async () => {
    const h = harness('full'); h.state('idle', 12)
    const old = drop(h.mailRoot, h.agent)
    const t = await openTask(h.agent)
    parkTask(h.agent, t, { until: null, why: 'waits on Desktop', ids: [old] }, h.stateRoot)
    patchWakeRecord(h.agent, { hold: { ids: [old], task: null, at: '', by: 'session', why: 'deferred' } }, h.stateRoot)
    const ws = createWakeState()
    for (let m = 0; m <= 24 * 60; m += 60) expect((await h.tick(ws, m)).why).toMatch(/^held/)
    expect(h.spawned).toBe(0)
    drop(h.mailRoot, h.agent)
    expect((await h.tick(ws, 24 * 60 + 1)).action).toBe('woke')
    expect(readWakeRecord(h.agent, h.stateRoot).parked).toBeUndefined()
  })

  it('only the parked task is skipped: another open task still wakes; a closed task loses its park', async () => {
    const h = harness('full'); h.state('idle', 12)
    const a = await openTask(h.agent)
    parkTask(h.agent, a, { until: null, why: 'x', ids: [] }, h.stateRoot)
    expect((await h.tick(createWakeState(), 0)).why).toBe('nothing pending')
    const b = await openTask(h.agent)
    const d = await h.tick(createWakeState(), 1)
    expect([d.action, d.why.includes(b), d.why.includes(a)]).toEqual(['woke', true, false])
    await query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [a])
    standingParks(h.agent, [], h.stateRoot, Date.now(), [b])
    expect(readWakeRecord(h.agent, h.stateRoot).parked).toBeUndefined()
  })

  it('parseUntil: HH:MM is the next one to come; parkEnded names its event', () => {
    const now = new Date(2026, 11, 21, 15, 20).getTime()
    expect(parseUntil('22:50', now).getTime()).toBe(new Date(2026, 11, 21, 22, 50).getTime())
    expect(parseUntil('08:00', now).getTime()).toBe(new Date(2026, 11, 22, 8, 0).getTime())
    expect(() => parseUntil('soon', now)).toThrow(/HH:MM/)
    const p = { until: new Date(now + MIN).toISOString(), why: '', at: '', ids: ['a'] }
    expect([parkEnded(p, ['a'], now), parkEnded(p, ['a', 'bbbbbbbbbb'], now), parkEnded(p, [], now + MIN)]).toEqual([null, 'new mail (bbbbbbbb)', `its time came (${p.until})`])
  })
})

describe('a wake that breaks', () => {
  it('backs off 15 min, 1 h, 3 h; one push per streak; success clears it', async () => {
    const h = harness('full'); h.state('idle', 12); drop(h.mailRoot, h.agent)
    h.child = { pid: 1, exitCode: 1 }
    const ws = createWakeState()
    const wokeAt: number[] = []
    for (let m = 0; m <= 600; m += 5) if ((await h.tick(ws, m)).action === 'woke') wokeAt.push(m)
    expect(wokeAt).toEqual([0, 20, 85, 270, 455]) // each end is seen on the next 5-min tick, then the delay runs
    expect(h.pushes.filter((p) => p.includes('wake failed:') && p.includes('Next try'))).toHaveLength(1)
    expect(h.faults).toHaveLength(1)
    expect(h.pushes).toHaveLength(1) // the fault does not push the same news again
    h.child = { pid: 1, exitCode: 0 }
    await h.tick(ws, 700)
    await h.tick(ws, 701)
    expect(readWakeRecord(h.agent, h.stateRoot).fail).toBeUndefined()
  })

  it('a round cut off while the daemon was down is retried; one that finished is not called a failure', async () => {
    for (const [body, failed] of [['partial', true], [JSON.stringify({ type: 'result', is_error: false, result: 'done' }), false]] as const) {
      const h = harness('full'); h.state('idle', 12); drop(h.mailRoot, h.agent)
      const log = join(tmp('bion-log-'), 'w.log'); writeFileSync(log, body)
      patchWakeRecord(h.agent, { run: { pid: 0, startedAt: new Date().toISOString(), maxRunMs: MIN, profile: 'full', sessionId: 's', log, ids: ['gone'], task: null } }, h.stateRoot)
      const d = await wakeTick(createWakeState(), h.opts)
      expect([d[0]!.action, d[0]!.why]).toEqual(failed ? ['failed', 'cut off by a daemon restart or reboot'] : ['woke', 'idle 12 min, unread 1, full round'])
    }
  })

  it('a wake killed by a signal counts as ended, not as running for ever', async () => {
    const h = harness('full'); h.state('idle', 12); drop(h.mailRoot, h.agent)
    h.child = { pid: 1, exitCode: null, signalCode: 'SIGTERM' }
    const ws = createWakeState()
    await h.tick(ws, 0)
    expect((await h.tick(ws, 1)).why).toMatch(/next try/)
  })

  it('names the cause from the CLI result: usage limit, sign-in, time limit, plain exit; success is null', () => {
    const d = tmp('bion-log-')
    const run = (o: object | string, exitCode: number | null, extra = {}) => {
      const p = join(d, `${randomUUID()}.log`)
      writeFileSync(p, typeof o === 'string' ? o : `noise\n${JSON.stringify({ type: 'result', ...o })}\n`)
      return wakeFailure({ exitCode, wakeLog: p, ...extra })
    }
    expect(run({ is_error: false, result: 'Report sent; the usage limit reached case is tested.' }, 0)).toBeNull()
    expect(run({ is_error: true, result: "You've hit your session limit · resets 3pm" }, 1)).toBe('usage limit reached')
    expect(run('Invalid API key · Please run /login', 1)).toMatch(/sign-in expired/)
    expect(run({ is_error: true, result: 'boom' }, 0)).toBe('claude exited with code 0')
    expect(run('', 1, { timedOut: true })).toMatch(/time limit/)
    // a transcript that only quotes such words, cut off without a result, is no sign-in or limit problem
    const quoted = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'usage limit reached, run /login, "result"' }] } })
    expect(run(`${quoted}\n`, 1)).toBe('claude exited with code 1')
  })

  it('a CLI that lost a flag is never launched: failure recorded and pushed', async () => {
    const h = harness('full'); h.state('idle', 12); drop(h.mailRoot, h.agent)
    const d = await h.tick(createWakeState(), 0, { preflight: async () => 'claude 9.0 no longer has --session-id' })
    expect([d.action, h.spawned]).toEqual(['failed', 0])
    expect(h.pushes[0]).toMatch(/no longer has --session-id/)
    const help = '-p, --print\n --session-id <uuid>\n --output-format <f>\n --verbose\n --permission-mode <m>\n --allowedTools, --allowed-tools\n --disallowedTools\n --add-dir <d>'
    expect(missingFlags(help, 'full')).toEqual([])
    expect(missingFlags(help.replace('--add-dir', '--add-directory'), 'full')).toEqual(['--add-dir'])
  })
})

describe('one lane, one session', () => {
  it('an interactive session is told a full wake holds the lane; not for a dead pid, an over-age run or a narrow wake', () => {
    const root = tmp('bion-st-')
    const run = { pid: process.pid, startedAt: new Date().toISOString(), maxRunMs: 60 * MIN, profile: 'full' as const, sessionId: 's', log: null, ids: [], task: null }
    patchWakeRecord('kov3', { run }, root)
    expect(laneNews('kov3', 'mine', { root })?.context).toMatch(/kov3\/round s has held the lane.*do not edit.*bion lane take kov3/)
    expect(liveWakeRun('kov3', root, Date.now(), () => false)).toBeNull()
    expect(liveWakeRun('kov3', root, Date.now() + 71 * MIN)).toBeNull()
    patchWakeRecord('kov3', { run: { ...run, profile: 'narrow' } }, root)
    expect(laneNews('kov3', 'mine', { root })).toBeNull()
  })

  it('the Stop gate does not order an interactive session to poll while a full wake holds the lane; it does once the wake is over', async () => {
    const { runHook } = await import('../src/cli/hook.js')
    const root = tmp('bion-st-'), mail = tmp('bion-mail-')
    const keep = { s: process.env.BION_STATE_DIR, m: process.env.BION_MAIL_ROOT }
    process.env.BION_STATE_DIR = root; process.env.BION_MAIL_ROOT = mail
    const w = process.stdout.write
    const stop = async () => {
      let out = ''
      ;(process.stdout as any).write = (s: string) => ((out += s), true)
      try { await runHook('stop', 'kov3', { session_id: 'mine', cwd: root }) } finally { process.stdout.write = w }
      return JSON.parse(out)
    }
    try {
      drop(mail, 'kov3')
      patchWakeRecord('kov3', { run: { pid: process.pid, startedAt: new Date().toISOString(), maxRunMs: 60 * MIN, profile: 'full', sessionId: 's', log: null, ids: [], task: null } })
      expect(await stop()).toEqual({})
      patchWakeRecord('kov3', { run: undefined })
      expect((await stop()).decision).toBe('block')
    } finally {
      for (const [k, v] of [['BION_STATE_DIR', keep.s], ['BION_MAIL_ROOT', keep.m]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  })

  it('the daemon lock: a live pid with an old heartbeat is a reused pid, and is reclaimed', () => {
    const d = tmp('bion-lock-'), p = join(d, 'daemon.pid')
    const beat = (minsAgo: number) => writeFileSync(join(d, 'heartbeat.json'), JSON.stringify({ pid: 111, ts: new Date(Date.now() - minsAgo * MIN).toISOString(), tick: 1 }))
    writeFileSync(p, '111'); beat(1)
    expect(acquireLock(p, () => true, 999).acquired).toBe(false)
    beat(6)
    expect(acquireLock(p, () => true, 999)).toEqual({ acquired: true, reclaimed: true })
  })
})

describe('phone push (Part C)', () => {
  const real = globalThis.fetch
  let root = ''
  beforeEach(() => { root = tmp('bion-st-'); process.env.BION_STATE_DIR = root })
  afterEach(() => { globalThis.fetch = real; env.ntfyUrl = ''; env.ntfyToken = ''; delete process.env.BION_STATE_DIR })
  const input = { title: 'Bion FAULT: kov3', message: 'm', priority: 4, tags: ['bion'] }

  it('dry-run without a URL: no request, one log line', async () => {
    globalThis.fetch = (() => { throw new Error('must not be called') }) as any
    await pushForces(input, `t:${randomUUID()}`)
    const log = readFileSync(join(root, 'live-notify.log'), 'utf8')
    expect(log.trim().split('\n')).toHaveLength(1)
    expect(log).toMatch(/\[ntfy\] "Bion FAULT: kov3" prio=4 tags=bion dry-run/)
  })

  it('network down: never throws, never logs the URL or token, stays in the outbox and goes out on the next drain', async () => {
    env.ntfyUrl = 'https://ntfy.example/secret-topic'; env.ntfyToken = 'tk_secret'
    const key = `t:${randomUUID()}`
    globalThis.fetch = (async () => { throw new TypeError('fetch failed https://ntfy.example/secret-topic') }) as any
    await pushForces(input, key)
    const log = readFileSync(join(root, 'live-notify.log'), 'utf8')
    expect(log).toMatch(/failed \(TypeError\), kept for retry/)
    expect(log).not.toMatch(/secret|ntfy\.example/)
    expect((await query(`SELECT status FROM outbox WHERE dedup_key = $1`, [key])).rows[0]!.status).toBe('pending')
    let got = 0
    globalThis.fetch = (async () => { got++; return { ok: true, status: 200 } }) as any
    const { drainOutbox } = await import('../src/db/outbox.js')
    await drainOutbox({ notify: sendOrThrow })
    expect(got).toBeGreaterThan(0)
    expect((await query(`SELECT status FROM outbox WHERE dedup_key = $1`, [key])).rows[0]!.status).toBe('done')
  })

  it('a mail Desktop was not told about: a daemon-launched round pushes its report and its closing done; no note leaves the machine', () => {
    const m = (intent: string) => ({ from: 'kov3', to: 'desktop3', intent, note: 'private words' })
    expect(undeliveredPush(m('report'), 'abcdef12-x', {}).title).toBe('Bion: desktop3 was not told')
    expect(undeliveredPush(m('done'), 'abcdef12-x', {})).not.toBeNull()
    expect(undeliveredPush(m('report'), 'abcdef12-x', { BION_WAKE: 'full' }).title).toBe('Bion: kov3 sent a report')
    expect(undeliveredPush(m('done'), 'abcdef12-x', { BION_WAKE: 'full' }).title).toBe('Bion: kov3 sent a done')
    expect(JSON.stringify(undeliveredPush(m('report'), 'abcdef12-x', {}))).not.toContain('private')
  })

  it('a 503 and a 403 both throw: a refused push is never taken for a sent one', async () => {
    env.ntfyUrl = 'https://ntfy.example/x'
    globalThis.fetch = (async () => ({ ok: false, status: 503 })) as any
    await expect(sendOrThrow(input)).rejects.toThrow('503')
    globalThis.fetch = (async () => ({ ok: false, status: 403 })) as any
    await expect(sendOrThrow(input)).rejects.toThrow('403')
    expect(pushLogLine(input, 'x')).not.toContain('ntfy.example')
  })
})
