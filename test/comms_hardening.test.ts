import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { query, pool, readState, setState } from '../src/index.js'
import { isAsleep, patchState, setSleepFlag } from '../src/core/agentState.js'
import { deskFor, firstNotice, lastAssistantText, shortNote, unreadInjection } from '../src/core/hookPackets.js'
import { agentFromCwdTree, resolveAgent } from '../src/cli/hookInput.js'
import { createWakeState, wakeCommand, wakeEnv, wakePrompt, wakeTick } from '../src/daemon/wake.js'
import { agentStatusRows } from '../src/core/agentStatusView.js'

// Comms hardening (BION-COMMS-HARDENING-KOV-directive.md, 8 Dec 2026): hook packets, agent identity, the sleep flag, the daemon wake, agent_status.

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p))
function drop(mailRoot: string, agent: string, body = '@intent directive\n@note do the thing\n@field a=b\n'): string {
  const d = join(mailRoot, agent, 'proj', 'unread')
  mkdirSync(d, { recursive: true })
  const name = `${randomUUID()}.md`
  writeFileSync(join(d, name), body)
  return name.replace(/\.md$/, '')
}

describe('hook packets (H2/H3)', () => {
  it('deskFor pairs kov2 with desktop2, kov3 with desktop3, kov4 with desktop4, and everyone else with desktop', () => {
    expect(deskFor('kov')).toBe('desktop')
    expect(deskFor('kov2')).toBe('desktop2')
    expect(deskFor('kov3')).toBe('desktop3')
    expect(deskFor('kov4')).toBe('desktop4')
  })

  it('shortNote keeps the last line, drops markdown, caps 20 words', () => {
    expect(shortNote('**Done.** First line\n\n- the *last* `line` here\n')).toBe('the last line here')
    expect(shortNote(Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ')).split(' ')).toHaveLength(20)
    expect(shortNote('see [the report](C:/x.md) now')).toBe('see the report now')
    expect(shortNote('waiting: permission_prompt')).toBe('waiting: permission_prompt')
    expect(shortNote('## Heading\n> _quoted_ snake_case stays')).toBe('quoted snake_case stays')
  })

  it('lastAssistantText reads last_assistant_message, else the last assistant text in the transcript', () => {
    expect(lastAssistantText({ last_assistant_message: 'hello there' })).toBe('hello there')
    const d = tmp('bion-tr-')
    const tp = join(d, 't.jsonl')
    writeFileSync(tp, [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'older' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Newest words.' }, { type: 'tool_use', name: 'Bash' }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result' }] } }),
    ].join('\n') + '\n')
    expect(lastAssistantText({ transcript_path: tp })).toBe('Newest words.')
    expect(lastAssistantText({ transcript_path: join(d, 'missing.jsonl') })).toBe('')
  })

  it('unreadInjection lists the unread packets without consuming them; none -> null', () => {
    const mailRoot = tmp('bion-mail-')
    expect(unreadInjection('kov', mailRoot)).toBeNull()
    const id = drop(mailRoot, 'kov')
    const t = unreadInjection('kov', mailRoot)!
    expect(t).toContain('1 unread packet for kov')
    expect(t).toContain(`${id.slice(0, 8)} directive: do the thing`)
    expect(t).toContain('bion mail poll --as kov')
    expect(unreadInjection('kov', mailRoot)).not.toBeNull() // still unread
  })

  it('firstNotice reports one waiting prompt once per window', () => {
    const root = tmp('bion-st-')
    expect(firstNotice('kov', 'permission_prompt:Bash', 120_000, root, 1000)).toBe(true)
    expect(firstNotice('kov', 'permission_prompt:Bash', 120_000, root, 5000)).toBe(false)
    expect(firstNotice('kov', 'idle_prompt:x', 120_000, root, 6000)).toBe(true)
    expect(firstNotice('kov', 'permission_prompt:Bash', 120_000, root, 200_000)).toBe(true)
  })
})

describe('agent identity (H4)', () => {
  it('a .bion-agent file in the cwd or a parent names the agent; env and the session map still come first', () => {
    const root = tmp('bion-cwd-')
    const deep = join(root, 'fx-lab', 'a', 'b')
    mkdirSync(deep, { recursive: true })
    writeFileSync(join(root, 'fx-lab', '.bion-agent'), 'kov2\n')
    const stateRoot = tmp('bion-st-')
    expect(agentFromCwdTree(deep)).toBe('kov2')
    expect(agentFromCwdTree(root)).toBeUndefined()
    expect(resolveAgent('kov', { cwd: deep }, {}, stateRoot)).toBe('kov2')
    expect(resolveAgent('kov', { cwd: root }, {}, stateRoot)).toBe('kov')
    expect(resolveAgent('kov', { cwd: deep }, { BION_AGENT: 'kov9' }, stateRoot)).toBe('kov9')
    writeFileSync(join(stateRoot, 'session-agents.json'), JSON.stringify({ s1: 'kov3' }))
    expect(resolveAgent('kov', { cwd: deep, session_id: 's1' }, {}, stateRoot)).toBe('kov3')
  })
})

describe('sleep flag and hook packets through the real mail path', () => {
  const prev = { ...process.env }
  let stateRoot = '', mailRoot = ''
  beforeEach(() => {
    stateRoot = tmp('bion-st-')
    mailRoot = tmp('bion-mail-')
    process.env.BION_STATE_DIR = stateRoot
    process.env.BION_MAIL_ROOT = mailRoot
  })
  afterEach(() => {
    for (const k of ['BION_STATE_DIR', 'BION_MAIL_ROOT']) if (k in prev) process.env[k] = prev[k]; else delete process.env[k]
  })

  it('a sleep packet from desktop sets the flag; the next packet to the agent clears it; a sleep from kov does not count', async () => {
    const { sendMail } = await import('../src/cli/mail.js')
    await sendMail({ from: 'desktop', to: 'kov2', intent: 'sleep', refs: [], fields: { until: `x-${randomUUID()}` }, note: 'night' })
    expect(isAsleep('kov2')).toBe(true)
    await sendMail({ from: 'desktop2', to: 'kov2', intent: 'directive', refs: [], fields: { go: `y-${randomUUID()}` } })
    expect(isAsleep('kov2')).toBe(false)
    await sendMail({ from: 'kov', to: 'kov2', intent: 'sleep', refs: [], fields: { z: `z-${randomUUID()}` } })
    expect(isAsleep('kov2')).toBe(false)
  })

  it('hook notify: one status packet to the agent\'s Desktop naming the prompt, state waiting; the same prompt again sends nothing', async () => {
    const { runHook } = await import('../src/cli/hook.js')
    const before = (await query<{ n: string }>(`SELECT count(*) AS n FROM messages WHERE sender = 'kov2' AND recipient = 'desktop2'`)).rows[0]!.n
    const msg = `Claude needs your permission to use Bash ${randomUUID()}`
    await runHook('notify', 'kov2', { notification_type: 'permission_prompt', message: msg, session_id: 'sx', cwd: mailRoot })
    await runHook('notify', 'kov2', { notification_type: 'permission_prompt', message: msg, session_id: 'sx', cwd: mailRoot })
    const after = (await query<{ n: string }>(`SELECT count(*) AS n FROM messages WHERE sender = 'kov2' AND recipient = 'desktop2'`)).rows[0]!.n
    expect(Number(after) - Number(before)).toBe(1)
    expect(readState('kov2')!.state).toBe('waiting')
    const { listBox } = await import('../src/mailbox/mailbox.js')
    const { readFileSync } = await import('node:fs')
    const body = listBox('desktop2', 'unread').map((p) => readFileSync(p, 'utf8')).join('\n')
    expect(body).toContain('@intent status')
    expect(body).toContain('waiting: permission_prompt')
    expect(body).toContain(msg.slice(0, 60))
  })

  it('hook session-end twice with the same reason sends two packets (an identical packet would be dropped as a duplicate)', async () => {
    const { runHook } = await import('../src/cli/hook.js')
    const count = async () => Number((await query<{ n: string }>(`SELECT count(*) AS n FROM messages WHERE sender = 'kov' AND recipient = 'desktop'`)).rows[0]!.n)
    const before = await count()
    await runHook('session-end', 'kov', { reason: 'other', session_id: 'se1', cwd: stateRoot })
    await new Promise((r) => setTimeout(r, 5))
    await runHook('session-end', 'kov', { reason: 'other', session_id: 'se1', cwd: stateRoot })
    expect((await count()) - before).toBe(2)
    expect(readState('kov')!.state).toBe('down')
  })

  it('hook session-start: state up, session folder kept, unread injected as additionalContext', async () => {
    const { runHook } = await import('../src/cli/hook.js')
    drop(mailRoot, 'kov')
    const out: string[] = []
    const w = process.stdout.write.bind(process.stdout)
    ;(process.stdout as any).write = (s: string) => (out.push(String(s)), true)
    try {
      await runHook('session-start', 'kov', { session_id: 's-start', cwd: stateRoot, source: 'startup' })
    } finally {
      ;(process.stdout as any).write = w
    }
    const j = JSON.parse(out.join('').trim())
    expect(j.hookSpecificOutput.hookEventName).toBe('SessionStart')
    expect(j.hookSpecificOutput.additionalContext).toMatch(/1 unread packet for kov.*Poll and act before anything else/)
    const st = readState('kov')!
    expect(st.state).toBe('up')
    expect(st.session_cwd).toBe(stateRoot)
    expect(st.turn_started).toBeTruthy()
  })

  it('hook stop: a turn without a packet gets an auto status packet (last words as the note), then the stop is allowed (poll-only)', async () => {
    const { runHook } = await import('../src/cli/hook.js')
    await setState('kov', 'working', { turn: true })
    const out: string[] = []
    const w = process.stdout.write.bind(process.stdout)
    ;(process.stdout as any).write = (s: string) => (out.push(String(s)), true)
    const words = `Finished the ring model ${randomUUID().slice(0, 6)}.`
    try {
      await runHook('stop', 'kov', { session_id: 's-stop', cwd: stateRoot, last_assistant_message: `Long text.\n\n${words}` })
    } finally {
      ;(process.stdout as any).write = w
    }
    expect(JSON.parse(out.join('').trim())).toEqual({}) // poll-only: nothing pending after the auto packet, so the stop goes through
    const { listBox } = await import('../src/mailbox/mailbox.js')
    const { readFileSync } = await import('node:fs')
    expect(listBox('desktop', 'unread').map((p) => readFileSync(p, 'utf8')).join('\n')).toContain(words)
  })
})

describe('daemon wake (H5)', () => {
  const base = (stateRoot: string, agent: string, state: any, minsAgo: number) => {
    patchState(agent, { state, since: new Date(Date.now() - minsAgo * 60_000).toISOString(), session_id: 'sess-1', cwd: stateRoot, session_cwd: stateRoot }, stateRoot)
  }
  function harness() {
    const stateRoot = tmp('bion-st-'), mailRoot = tmp('bion-mail-')
    const spawned: string[] = [], sent: string[] = [], faults: string[] = []
    const opts = {
      stateRoot, mailRoot, exec: pool(),
      spawnWake: (a: string) => { spawned.push(a); return { pid: 1, exitCode: 0 } },
      sendPacket: async (a: string, intent: string, note: string) => { sent.push(`${a} ${intent} ${note}`) },
      notify: async (line: string) => { faults.push(line) },
      push: async () => {},
    }
    return { stateRoot, mailRoot, spawned, sent, faults, opts }
  }

  it('wakes an agent idle over 2 min with unread mail; logs agent.wake; Desktop gets "woke"', async () => {
    const h = harness()
    const agent = `w-${randomUUID().slice(0, 6)}`
    base(h.stateRoot, agent, 'idle', 3)
    drop(h.mailRoot, agent)
    const d = await wakeTick(createWakeState(), { ...h.opts, agents: [agent] })
    expect(d[0]!.action).toBe('woke')
    expect(h.spawned).toEqual([agent])
    expect(h.sent[0]).toMatch(new RegExp(`^${agent} status woke ${agent}: idle 3 min, unread 1`))
    const ev = await query(`SELECT 1 FROM events WHERE kind = 'agent.wake' AND payload->>'agent' = $1`, [agent])
    expect(ev.rows.length).toBe(1)
  })

  it('never wakes: working, quiet under 2 min, sleep flag, nothing pending, waiting-mail with only an open task', async () => {
    const h = harness()
    const ids = Array.from({ length: 5 }, () => `w-${randomUUID().slice(0, 6)}`)
    base(h.stateRoot, ids[0]!, 'working', 30); drop(h.mailRoot, ids[0]!)
    base(h.stateRoot, ids[1]!, 'idle', 1); drop(h.mailRoot, ids[1]!)
    base(h.stateRoot, ids[2]!, 'idle', 30); drop(h.mailRoot, ids[2]!); setSleepFlag(ids[2]!, 't', h.stateRoot)
    base(h.stateRoot, ids[3]!, 'idle', 30)
    base(h.stateRoot, ids[4]!, 'waiting-mail', 30)
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'in_progress')`, [`t-${randomUUID().slice(0, 8)}`, ids[4]])
    const d = await wakeTick(createWakeState(), { ...h.opts, agents: ids })
    expect(d.map((x) => x.action)).toEqual(['skip', 'skip', 'skip', 'skip', 'skip'])
    expect(d.map((x) => x.why)).toEqual(['state working', 'quiet 60 s', 'sleep flag', 'nothing pending', 'nothing pending'])
    expect(h.spawned).toEqual([])
  })

  it('an open task alone wakes an idle or down agent; a running wake is not doubled; new mail always wakes, however many wakes the hour had; over 6 one phone alarm an hour', async () => {
    const h = harness()
    const agent = `w-${randomUUID().slice(0, 6)}`
    base(h.stateRoot, agent, 'down', 20)
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'claimed')`, [`t-${randomUUID().slice(0, 8)}`, agent])
    const ws = createWakeState()
    let t = Date.now()
    const running = { pid: 2, exitCode: null as number | null }
    const d1 = await wakeTick(ws, { ...h.opts, agents: [agent], spawnWake: (a) => { h.spawned.push(a); return running } }, t)
    expect(d1[0]!.action).toBe('woke')
    expect((await wakeTick(ws, { ...h.opts, agents: [agent] }, (t += 60_000)))[0]!.why).toBe('a wake is still running')
    running.exitCode = 0
    const pushes: string[] = []
    const opts = { ...h.opts, agents: [agent], push: async (title: string, message: string) => { pushes.push(`${title}: ${message}`) } }
    for (let n = 2; n <= 10; n++) {
      drop(h.mailRoot, agent)
      expect((await wakeTick(ws, opts, (t += 60_000)))[0]!.action).toBe('woke')
      expect(pushes).toHaveLength(n > 6 ? 1 : 0)
    }
    expect(pushes[0]).toBe(`Bion: ${agent} woken 7 times: ${agent} was woken 7 times in the last hour. Nothing is blocked.`)
    expect(h.spawned).toHaveLength(10)
    expect(h.sent.filter((s) => !s.includes(` status woke ${agent}: `))).toEqual([]) // no cap packet
    // the brake that stays: the same work left as it was is held, not woken for again
    expect((await wakeTick(ws, opts, (t += 60_000)))[0]!.why).toMatch(/^held: /)
    for (let n = 0; n < 7; n++) { drop(h.mailRoot, agent); await wakeTick(ws, opts, (t += n ? 60_000 : 3_600_000)) }
    expect(pushes).toHaveLength(2) // a new hour over the threshold alarms again
  })

  it('the wake command resumes the agent\'s own session in its start folder, in the configured permission mode', () => {
    const d = tmp('bion-cwd-')
    const st = { agent: 'kov', session_id: 'abc', session_cwd: d, cwd: 'C:/nowhere-x' } as any
    expect(wakeCommand(st, {})).toEqual({ cmd: 'claude', args: ['--resume', 'abc', '-p', wakePrompt('kov'), '--permission-mode', 'default', '--allowedTools', 'Bash(bion:*)', 'PowerShell(bion:*)', 'Read', 'Edit(./**)'], cwd: d })
    expect(wakeCommand({ agent: 'kov2', session_id: null, cwd: d } as any, { BION_WAKE_PERMISSION_MODE: 'acceptEdits', BION_WAKE_ALLOWED_TOOLS: 'Bash(bion:*), Read' }).args).toEqual(['-p', wakePrompt('kov2'), '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(bion:*)', 'Read'])
    expect(wakeCommand(st, {}).args).not.toContain('bypassPermissions')
    expect(wakeEnv('kov2', { PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_MESSAGING_SOCKET: 's', CLAUDE_EFFORT: 'high' })).toEqual({ PATH: 'p', CLAUDE_EFFORT: 'high', BION_AGENT: 'kov2' })
  })
})

describe('agent_status (H6)', () => {
  it('one row per agent with unread, task, last in/out, sleep flag and a fault for quiet + unread over 10 min', async () => {
    const stateRoot = tmp('bion-st-'), mailRoot = tmp('bion-mail-')
    const a = `s-${randomUUID().slice(0, 6)}`, b = `s-${randomUUID().slice(0, 6)}`
    patchState(a, { state: 'idle', since: new Date(Date.now() - 15 * 60_000).toISOString() }, stateRoot)
    patchState(b, { state: 'waiting-mail', since: new Date().toISOString() }, stateRoot)
    drop(mailRoot, a); drop(mailRoot, b)
    setSleepFlag(b, 't', stateRoot)
    const rows = await agentStatusRows(pool(), { stateRoot, mailRoot, agents: [a, b] })
    expect(rows[0]).toMatchObject({ agent: a, state: 'idle', unread: 1, asleep: false })
    expect(rows[0]!.fault).toMatch(/idle 15 min with 1 unread/)
    expect(rows[1]).toMatchObject({ agent: b, state: 'waiting-mail', unread: 1, asleep: true, fault: null })
  })
})


describe('notify spec (Desk 11 Dec): FAULT line from the daemon', () => {
  const base = (stateRoot: string, agent: string, state: any, minsAgo: number) => {
    patchState(agent, { state, since: new Date(Date.now() - minsAgo * 60_000).toISOString(), session_id: 'sess-1', cwd: stateRoot, session_cwd: stateRoot }, stateRoot)
  }
  function harness() {
    const stateRoot = tmp('bion-st-'), mailRoot = tmp('bion-mail-')
    const faults: string[] = []
    const opts = {
      stateRoot, mailRoot, exec: pool(),
      spawnWake: () => ({ pid: 1, exitCode: 0 }),
      sendPacket: async () => {},
      notify: async (line: string) => { faults.push(line) },
      push: async () => {},
    }
    return { stateRoot, mailRoot, faults, opts }
  }
  it('idle with no work: zero FAULT lines', async () => {
    const h = harness()
    const agent = `f-${randomUUID().slice(0, 6)}`
    base(h.stateRoot, agent, 'waiting-mail', 30)
    const ws = createWakeState()
    for (let i = 0; i < 5; i++) await wakeTick(ws, { ...h.opts, agents: [agent] }, Date.now() + i * 60_000)
    expect(h.faults).toEqual([])
  })
  it('a pending task without a report, idle over 5 min: exactly one FAULT, again only after it clears and recurs', async () => {
    const h = harness()
    const agent = `f-${randomUUID().slice(0, 6)}`
    const task = `t-${randomUUID().slice(0, 8)}`
    base(h.stateRoot, agent, 'waiting-mail', 4)
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'claimed')`, [task, agent])
    const ws = createWakeState()
    let t = Date.now()
    await wakeTick(ws, { ...h.opts, agents: [agent] }, t) // idle 4 min: not yet
    expect(h.faults).toEqual([])
    for (let i = 0; i < 6; i++) await wakeTick(ws, { ...h.opts, agents: [agent] }, (t += 60_000))
    expect(h.faults).toEqual([`[${agent}] FAULT: idle, ${task} pending`])
    await query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [task])
    await wakeTick(ws, { ...h.opts, agents: [agent] }, (t += 60_000)) // cleared
    drop(h.mailRoot, agent)
    await wakeTick(ws, { ...h.opts, agents: [agent] }, (t += 60_000)) // recurs: unread mail
    expect(h.faults.length).toBe(2)
    expect(h.faults[1]).toMatch(/FAULT: idle, 1 unread mail pending/)
  })
  it('the wake prompt peeks first and leaves mail it cannot do unread (rule D)', () => {
    const p = wakePrompt('kov')
    expect(p).toContain('bion mail peek --as kov')
    expect(p).toContain('do NOT poll')
  })
  it('working agents never fault', async () => {
    const h = harness()
    const agent = `f-${randomUUID().slice(0, 6)}`
    base(h.stateRoot, agent, 'working', 30)
    drop(h.mailRoot, agent)
    await wakeTick(createWakeState(), { ...h.opts, agents: [agent] })
    expect(h.faults).toEqual([])
  })
})
