import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pool, query, readState } from '../src/index.js'
import { patchState, setState } from '../src/core/agentState.js'
import {
  addAsk, adoptWorkingWindow, badAction, callerFromEnv, claimLane, heldByOther, laneHolder, laneNews, latestStep, openAsks, readAsks, readSession,
  releaseLane, safeLine, tag, type Caller,
} from '../src/core/lane.js'
import { liveWakeRun, patchWakeRecord, type WakeRun } from '../src/core/wakeRecord.js'
import { answerAsk, takeLane } from '../src/cli/lane.js'
import { liveNotifyLine, requireLane, undeliveredPush, type SendArgs } from '../src/cli/mail.js'
import { runHook } from '../src/cli/hook.js'
import { createWakeState, fullWakePrompt, wakeTick, type WakeChild, type WakeOptions } from '../src/daemon/wake.js'
import { repoPath } from '../src/paths.js'

// The lane lock (ruling ef03b037, 21 Dec 2026): one session of an agent at a time holds its lane.

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p))
const MIN = 60_000
const win = (session = 'win-1111-x'): Caller => ({ session, kind: 'window', pid: process.pid })
const iso = (minsAgo = 0) => new Date(Date.now() - minsAgo * MIN).toISOString()
const liveRun = (over: Partial<WakeRun> = {}): WakeRun => ({ pid: process.pid, startedAt: iso(5), maxRunMs: 60 * MIN, profile: 'full', sessionId: 'round-22-x', log: null, ids: [], task: null, ...over })

let root = '', mail = '', wake = ''
const keep: Record<string, string | undefined> = {}
beforeEach(() => {
  root = tmp('bion-st-'); mail = tmp('bion-mail-'); wake = tmp('bion-wake-')
  for (const [k, v] of Object.entries({ BION_STATE_DIR: root, BION_MAIL_ROOT: mail, BION_WAKE_DIR: wake })) { keep[k] = process.env[k]; process.env[k] = v }
})
afterEach(() => { for (const [k, v] of Object.entries(keep)) v === undefined ? delete process.env[k] : (process.env[k] = v); vi.restoreAllMocks() })

describe('the holder', () => {
  it('a session is a window or a round by its environment; a plain shell is neither', () => {
    expect(callerFromEnv({})).toBeNull()
    expect(callerFromEnv({ CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: '12' })).toEqual({ session: 's', kind: 'window', pid: 12 })
    expect(callerFromEnv({ CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', BION_WAKE: 'full' })?.kind).toBe('round')
    expect(callerFromEnv({ CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })?.kind).toBe('round')
  })

  it('first come, first served; only the holder gives it back; a hold with a dead process or no sign of life for 90 min is over', () => {
    expect(claimLane('kov3', win()).ok).toBe(true)
    expect(claimLane('kov3', win()).ok).toBe(true)
    expect(claimLane('kov3', win('win-2'))).toMatchObject({ ok: false, holder: { session: 'win-1111-x' } })
    expect(releaseLane('kov3', 'win-2')).toBe(false)
    expect(laneHolder('kov3', root, Date.now(), () => false)).toBeNull()
    expect(laneHolder('kov3', root, Date.now() + 91 * MIN)).toBeNull()
    expect(laneHolder('kov3')?.session).toBe('win-1111-x')
    expect(releaseLane('kov3', 'win-1111-x')).toBe(true)
    expect(claimLane('kov3', win('win-2')).ok).toBe(true)
    expect(laneHolder('kov2')).toBeNull() // each agent has its own
  })

  it('a live full round holds the lane even when no lane file says so (an older daemon started it)', () => {
    patchWakeRecord('kov3', { run: liveRun() })
    expect(laneHolder('kov3')).toMatchObject({ session: 'round-22-x', kind: 'round' })
    expect(claimLane('kov3', win()).ok).toBe(false)
    expect(claimLane('kov3', { session: 'round-22-x', kind: 'round' }).ok).toBe(true)
  })

  it('two processes claiming at the same moment: exactly one gets it', async () => {
    const script = join(root, 'claim.mts')
    writeFileSync(script, `const { claimLane } = await import(${JSON.stringify('file:///' + repoPath('src/core/lane.ts').replace(/\\/g, '/'))})\nconst until = Number(process.argv[3]); while (Date.now() < until);\nconsole.log(claimLane('kov3', { session: process.argv[2], kind: 'window', pid: ${process.pid} }).ok)\n`)
    const at = String(Date.now() + 2500)
    const got = await Promise.all(['a', 'b', 'c', 'd'].map((s) => new Promise<string>((done) => {
      const c = spawn(process.execPath, [repoPath('node_modules/tsx/dist/cli.mjs'), script, s, at], { env: { ...process.env, BION_STATE_DIR: root } })
      let out = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d)); c.on('close', () => done(out.trim()))
    })))
    expect(got.sort()).toEqual(['false', 'false', 'false', 'true'])
    expect(existsSync(join(root, 'kov3.lane.lock'))).toBe(false)
  })
})

describe('mail is refused to a session without the lane', () => {
  it('poll and send: refused with the holder named; a free lane is taken; a person\'s shell and a Desktop are never refused', () => {
    patchWakeRecord('kov3', { run: liveRun() })
    expect(() => requireLane('kov3', 'poll its mail', undefined, win())).toThrow(/refused: kov3\/round round-22 holds.*kov3\/window win-1111 may not poll its mail.*lane take kov3/s)
    expect(() => requireLane('kov3', 'poll its mail', 'true', win())).toThrow(/refused/) // an override needs a reason
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => requireLane('kov3', 'poll its mail', 'Forces said so', win())).not.toThrow()
    expect(laneHolder('kov3')?.kind).toBe('round') // an override does not take it
    expect(() => requireLane('kov3', 'poll its mail', undefined, null)).not.toThrow()
    expect(() => requireLane('desktop3', 'poll its mail', undefined, win())).not.toThrow()
    requireLane('kov2', 'poll its mail', undefined, win())
    expect(laneHolder('kov2')?.session).toBe('win-1111-x')
  })

  it('the CLI itself: poll exits 1, the mail stays unread, peek still reads', () => {
    patchWakeRecord('kov3', { run: liveRun() })
    const d = join(mail, 'kov3', 'unread'); mkdirSync(d, { recursive: true })
    writeFileSync(join(d, `${randomUUID()}.md`), '@intent directive\n@field a=b\n')
    const run = (...a: string[]) => spawnSync(process.execPath, [repoPath('node_modules/tsx/dist/cli.mjs'), repoPath('src/cli/mail.ts'), ...a], {
      encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'win-1111-x', CLAUDE_CODE_ENTRYPOINT: 'cli', BION_LIVE_NOTIFY: 'off' },
    })
    const p = run('poll', '--as', 'kov3')
    expect([p.status, p.stderr]).toEqual([1, expect.stringMatching(/refused: kov3\/round/)])
    expect(run('send', '--from', 'kov3', '--to', 'desktop3', '--intent', 'report', '--field', 'a=b').status).toBe(1)
    expect(readdirSync(d)).toHaveLength(1)
    expect(existsSync(join(mail, 'desktop3'))).toBe(false)
    expect(run('peek', '--as', 'kov3').stdout).toMatch(/intent directive/)
  })
})

describe('who sent it', () => {
  it('the notify line and the push name the session', () => {
    const a: SendArgs = { from: 'kov3', to: 'desktop3', intent: 'report', refs: [], fields: { 'sent-by': tag('kov3', win()) }, note: 'done' }
    expect(liveNotifyLine(a, '12345678-x')).toBe('[kov3/window win-1111] mail 12345678 (report): done')
    expect(undeliveredPush(a, '12345678-x', {})?.message).toMatch(/from kov3\/window win-1111 is/)
  })

  it('a packet from the CLI carries the tag, and its sender is still the agent', async () => {
    const r = spawnSync(process.execPath, [repoPath('node_modules/tsx/dist/cli.mjs'), repoPath('src/cli/mail.ts'), 'send', '--from', 'kov3', '--to', 'desktop3', '--intent', 'report', '--field', `n=${randomUUID()}`], {
      encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'abcdef12-3', BION_WAKE: 'full', BION_LIVE_NOTIFY: 'off' },
    })
    expect(r.stderr).toBe('')
    const body = readFileSync(/^path: (.*)$/m.exec(r.stdout)![1]!.trim(), 'utf8')
    expect(body).toContain('@field sent-by=kov3/round abcdef12')
    expect((await query(`SELECT sender FROM messages WHERE id = $1`, [/^message id: (.*)$/m.exec(r.stdout)![1]!.trim()])).rows).toEqual([{ sender: 'kov3' }])
  })
})

describe('state per session', () => {
  it('an idle window cannot hide a working round, and a finished round cannot hide a working window', async () => {
    patchWakeRecord('kov3', { run: liveRun() })
    await setState('kov3', 'working', { session: 'round-22-x' })
    await setState('kov3', 'idle', { session: 'win-1111-x' })
    expect(readState('kov3')).toMatchObject({ state: 'working', session_id: 'round-22-x' })
    expect(readSession('kov3', 'win-1111-x')?.state).toBe('idle')
    // the window is typed in while the round works, then the round ends
    await setState('kov3', 'working', { session: 'win-1111-x' })
    patchState('kov3', { current_task: { id: 't-1', status: 'claimed', message_ref: null, since: iso() } })
    await setState('kov3', 'down', { session: 'round-22-x' })
    expect(readState('kov3')?.state).toBe('down')
    expect(adoptWorkingWindow('kov3')).toBeNull() // the round's process still lives
    patchWakeRecord('kov3', { run: undefined })
    expect(adoptWorkingWindow('kov3')?.session).toBe('win-1111-x')
    expect(readState('kov3')).toMatchObject({ state: 'working', session_id: 'win-1111-x', current_task: { id: 't-1' } })
  })

  it('hooks: a window without the lane is not gated, sends no packet and gets no mail; with it, the end of the turn gives it back', async () => {
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true })
    const d = join(mail, 'kov3', 'unread'); mkdirSync(d, { recursive: true })
    patchWakeRecord('kov3', { run: liveRun() })
    writeFileSync(join(d, `${randomUUID()}.md`), '@intent directive\n@note secret plan\n')
    const h = { session_id: 'win-1111-x', cwd: root }
    await runHook('prompt', 'kov3', h)
    expect(JSON.parse(out[0]!)).toMatchObject({ systemMessage: expect.stringMatching(/kov3\/round round-22 has held the lane for 5 min/) })
    expect(out[0]).not.toContain('secret plan')
    await runHook('notify', 'kov3', { ...h, notification_type: 'idle_prompt', message: 'x' })
    await runHook('stop', 'kov3', h)
    await runHook('session-end', 'kov3', h)
    expect(out.slice(1)).toEqual(['{}\n'])
    expect(existsSync(join(mail, 'desktop3'))).toBe(false)
    expect(readState('kov3')).toBeNull()

    patchWakeRecord('kov3', { run: undefined })
    await runHook('prompt', 'kov3', h)
    expect(out.at(-1)).toContain('secret plan')
    expect(laneHolder('kov3')?.session).toBe('win-1111-x')
    await runHook('stop', 'kov3', h)
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ decision: 'block' }) // mail is waiting: it keeps the lane and works on
    expect(laneHolder('kov3')).not.toBeNull()
    for (const f of readdirSync(d)) writeFileSync(join(root, f), readFileSync(join(d, f))), (await import('node:fs')).rmSync(join(d, f))
    await runHook('stop', 'kov3', h)
    expect(laneHolder('kov3')).toBeNull()
    await runHook('prompt', 'kov3', h)
    await runHook('notify', 'kov3', { ...h, notification_type: 'idle_prompt', message: 'y' }) // interrupted: no Stop hook
    expect(laneHolder('kov3')).toBeNull()
  })

  it('an opened window nobody has typed in holds nothing', async () => {
    await runHook('session-start', 'kov3', { session_id: 'win-1111-x', cwd: root })
    expect(laneHolder('kov3')).toBeNull()
  })
})

describe('the daemon', () => {
  const harness = () => {
    const agent = `a-${randomUUID().slice(0, 6)}`, h = { agent, spawned: [] as string[], child: { pid: process.pid, exitCode: null } as WakeChild, holderAtSpawn: null as string | null }
    const opts: WakeOptions = {
      stateRoot: root, mailRoot: mail, exec: pool(), agents: [agent], profileFor: () => 'full', sendPacket: async () => {}, notify: async () => {}, push: async () => {},
      spawnWake: (_a, _s, _p, _t, session) => { h.spawned.push(session); h.holderAtSpawn = laneHolder(agent)?.session ?? null; return Object.assign(h.child, { wakeSession: session }) },
    }
    const d = join(mail, agent, 'unread'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, `${randomUUID()}.md`), '@intent directive\n@note x\n')
    return Object.assign(h, { tick: async (ws: ReturnType<typeof createWakeState>, plus = 0) => (await wakeTick(ws, opts, Date.now() + plus * MIN)).at(-1)! })
  }

  it('starts no round while a window holds the lane, whatever its state says, and none beside a window that is mid-task', async () => {
    const h = harness(), ws = createWakeState()
    patchState(h.agent, { state: 'idle', since: iso(12), ts: iso(12), session_id: 'win-1111-x' })
    claimLane(h.agent, win(), { sticky: true })
    expect((await h.tick(ws)).why).toMatch(/window win-1111 holds the lane|bion lane release/)
    releaseLane(h.agent, 'win-1111-x', { force: true })
    // problem 6: the round said "down" last, while the window works
    await setState(h.agent, 'working', { session: 'win-1111-x' })
    patchState(h.agent, { state: 'down', since: iso(12), ts: iso(12), session_id: 'gone' })
    expect((await h.tick(ws)).why).toBe('state working')
    expect(h.spawned).toEqual([])
    await setState(h.agent, 'idle', { session: 'win-1111-x' }); releaseLane(h.agent, 'win-1111-x')
    expect((await h.tick(ws, 3)).action).toBe('woke')
  })

  it('claims the lane before the round starts, and frees it when the round has ended', async () => {
    const h = harness(), ws = createWakeState()
    patchState(h.agent, { state: 'idle', since: iso(12), ts: iso(12) })
    expect((await h.tick(ws)).action).toBe('woke')
    expect(h.holderAtSpawn).toBe(h.spawned[0])
    expect(heldByOther(h.agent, 'win-1111-x')).toMatchObject({ kind: 'round', session: h.spawned[0] })
    ;(h.child as { exitCode: number | null }).exitCode = 0
    await h.tick(ws)
    expect(laneHolder(h.agent)).toBeNull()
  })

  it('a round is told how to ask for a push', () => {
    expect(fullWakePrompt('kov3')).toMatch(/bion lane ask kov3 --action "git push origin main"/)
  })
})

describe('a request to the window', () => {
  it('takes one plain push, gh command or daemon restart; nothing that rewrites history or chains commands', () => {
    for (const ok of ['git push', 'git push origin main', 'gh run watch 123 --exit-status', 'restart-daemon']) expect(badAction(ok)).toBeNull()
    for (const bad of ['git push --force origin main', 'git push -f', 'git push origin +main', 'git push origin :main', 'git push --delete origin x', 'git push --no-verify', 'git push && rm x', 'gh pr list | sh', 'gh $(x)', 'rm -rf x', 'git pushx', 'git push\nrm x', 'gh auth token', 'restart-daemon -RotateLogins', `gh run list ${'x'.repeat(300)}`]) {
      expect(badAction(bad), bad).not.toBeNull()
    }
  })

  it('is shown at the prompt until answered; the answer mails the desk without the lane; a round cannot answer; a failed mail leaves it open', async () => {
    patchWakeRecord('kov3', { run: liveRun() })
    const a = addAsk('kov3', { action: 'git push origin main', cwd: 'C:/x', why: 'CI fix, approved', from: 'kov3/round round-22' })
    expect(addAsk('kov3', { action: 'git push origin main', cwd: 'C:/x', why: 'again', from: 'r' }).id).toBe(a.id)
    const news = laneNews('kov3', 'win-1111-x')!
    expect(news.person).toMatch(new RegExp(`kov3/round round-22 asks this window for one thing, ${a.id}: git push origin main in C:/x \\(CI fix, approved\\)`))
    expect(news.context).toMatch(/only when they say so/)
    const sent: SendArgs[] = [], send = async (s: SendArgs) => { sent.push(s) }
    await expect(answerAsk('kov3', a.id, 'done', 'ok', { session: 'r', kind: 'round' }, { mail: send })).rejects.toThrow(/from the window/)
    await expect(answerAsk('kov3', a.id, 'done', 'ok', win(), { mail: async () => { throw new Error('db down') } })).rejects.toThrow(/db down/)
    expect(openAsks('kov3')).toHaveLength(1)
    await answerAsk('kov3', a.id, 'done', 'pushed, CI green', win(), { mail: send })
    expect(sent).toMatchObject([{ from: 'kov3', to: 'desktop3', intent: 'report', fields: { result: 'pushed, CI green', outcome: 'done', 'sent-by': 'kov3/window win-1111' } }])
    expect(readAsks('kov3')).toMatchObject([{ status: 'done' }])
    await expect(answerAsk('kov3', a.id, 'done', 'twice', win(), { mail: send })).rejects.toThrow(/already done/)
    expect(laneHolder('kov3')?.kind).toBe('round')
  })
})

describe('what the window sees of the round', () => {
  const say = (o: object) => JSON.stringify(o) + '\n'
  const text = (t: string, over = {}) => say({ type: 'assistant', message: { content: [{ type: 'text', text: t }] }, ...over })

  it('its latest step, without a subagent\'s, an address or a token', () => {
    const log = join(wake, 'kov3-2026.log')
    writeFileSync(log, text('First.') + say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { description: 'Run the tests', command: 'x' } }] } }) + text('deep', { parent_tool_use_id: 't' }) + say({ type: 'user', message: { content: [] } }))
    expect(latestStep(log)).toBe('Run the tests')
    patchWakeRecord('kov3', { run: liveRun({ log }) })
    expect(laneNews('kov3', 'win-1111-x')?.person).toMatch(/Latest step: Run the tests/)
    const s = safeLine('mail a.b@c.example key sk_live_4f9a8b7c6d5e4f3a2b1c see https://h.example/p?t=1\nend')
    expect(s).toBe('mail [address] key sk_l… see https://h.example/… end')
  })

  it('its result, once per window, when it has ended', () => {
    writeFileSync(join(wake, 'kov3-2026.log'), text('x') + say({ type: 'result', is_error: false, result: 'R8 reported.' }))
    expect(laneNews('kov3', 'win-1111-x')?.person).toMatch(/kov3's last round finished 0 min ago: R8 reported\./)
    expect(laneNews('kov3', 'win-1111-x')).toBeNull()
    expect(laneNews('kov3', 'win-2')).not.toBeNull()
  })
})

describe('takeover', () => {
  it('stops the round, lists its unfinished tasks, and holds the lane between turns until released', async () => {
    const id = `t-${randomUUID().slice(0, 8)}`
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'half done', 'kov3', 'in_progress')`, [id])
    let alive = true
    const killed: number[] = []
    patchWakeRecord('kov3', { run: liveRun({ pid: 4242 }) })
    const out = (await takeLane('kov3', win(), { exec: pool(), alive: (p) => p !== 4242 || alive, kill: (p) => { killed.push(p); alive = false } })).join('\n')
    expect(killed).toEqual([4242])
    expect(out).toMatch(new RegExp(`stopped the round \\(pid 4242.*${id} \\(in_progress\\) half done.*git status`, 's'))
    expect(readState('kov3')).toMatchObject({ state: 'working', session_id: 'win-1111-x' })
    expect(releaseLane('kov3', 'win-1111-x')).toBe(false) // the end of a turn does not end a takeover
    expect(laneHolder('kov3')).toMatchObject({ sticky: true })
    expect(releaseLane('kov3', 'win-1111-x', { force: true })).toBe(true)
    await query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [id])
  })

  it('a round or a plain shell cannot take over, and a round that will not stop keeps the lane', async () => {
    patchWakeRecord('kov3', { run: liveRun() })
    await expect(takeLane('kov3', null)).rejects.toThrow(/inside the window/)
    await expect(takeLane('kov3', { session: 'r', kind: 'round' })).rejects.toThrow(/only a window/)
    await expect(takeLane('kov3', win(), { kill: () => { throw new Error('not a Claude Code process') } })).rejects.toThrow(/not a Claude/)
    expect(laneHolder('kov3')).toMatchObject({ kind: 'round', session: 'round-22-x' })
    expect(liveWakeRun('kov3')).not.toBeNull()
    patchWakeRecord('kov3', { run: undefined })
    expect(laneHolder('kov3')).toBeNull()
  })
})
