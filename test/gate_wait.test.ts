import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gate, waitForMail, setState, readState, query, pool, REASON_UNREAD, REASON_REPORT } from '../src/index.js'
import { reasonWait, WAIT_SPIN_LIMIT } from '../src/core/gate.js'
import { setSleepFlag, isAsleep } from '../src/core/agentState.js'

// §7.2 the Stop gate and the cheap wait.

function dirs(): { stateRoot: string; mailRoot: string; agent: string } {
  return {
    stateRoot: mkdtempSync(join(tmpdir(), 'bion-st-')),
    mailRoot: mkdtempSync(join(tmpdir(), 'bion-mail-')),
    agent: `t-${randomUUID().slice(0, 8)}`,
  }
}

function drop(mailRoot: string, agent: string, name = `${randomUUID()}.md`, project = 'proj'): string {
  const d = join(mailRoot, agent, project, 'unread')
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, name), '@intent go\n')
  return name
}

describe('bion gate', () => {
  it('unread mail blocks the stop with the poll reason (Claude Code block shape)', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    drop(mailRoot, agent)
    const d = await gate(agent, {}, { stateRoot, mailRoot, exec: pool() })
    expect(d.reason).toBe(REASON_UNREAD)
    expect(d.output).toEqual({ continue: true, decision: 'block', reason: REASON_UNREAD })
  })

  it('an open task with no packet sent this turn blocks with the report reason; a sent packet clears it', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    await setState(agent, 'working', { stateRoot, mailRoot, turn: true })
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'in_progress')`, [`t-${randomUUID().slice(0, 8)}`, agent])
    const d1 = await gate(agent, {}, { stateRoot, mailRoot, exec: pool() })
    expect(d1.reason).toBe(REASON_REPORT)

    await query(
      `INSERT INTO messages (sender, recipient, content_sha256, dedup_key, origin) VALUES ($1, 'desktop', $2, $2, $1)`,
      [agent, `sha-${randomUUID()}`],
    )
    const d2 = await gate(agent, {}, { stateRoot, mailRoot, exec: pool() })
    expect(d2.reason).toBe(reasonWait(agent)) // H1: reported, nothing else pending: wait for mail, never a plain stop
  })

  it('H1: nothing pending never stops: the reason is the mail wait (block shape)', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const d = await gate(agent, { session_id: 's9' }, { stateRoot, mailRoot, exec: pool() })
    expect(d.reason).toBe(reasonWait(agent))
    expect(d.reason).toBe(`run: bion mail wait ${agent} --max 540, then poll`)
    expect(d.output).toEqual({ continue: true, decision: 'block', reason: reasonWait(agent) })
  })

  it('H1 spin guard: stops without a mail wait between them add up; after the limit the agent may stop (idle); a wait resets the count', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    for (let i = 0; i < WAIT_SPIN_LIMIT; i++) expect((await gate(agent, { stop_hook_active: i > 0 }, { stateRoot, mailRoot })).reason).toBe(reasonWait(agent))
    const last = await gate(agent, { stop_hook_active: true }, { stateRoot, mailRoot })
    expect(last.reason).toBeNull()
    expect(last.note).toMatch(/spin guard/)
    expect(readState(agent, stateRoot)!.state).toBe('idle')
    for (let i = 0; i < WAIT_SPIN_LIMIT; i++) await gate(agent, { stop_hook_active: true }, { stateRoot, mailRoot })
    await waitForMail(agent, 1, { stateRoot, mailRoot, pollMs: 100 }) // the idle loop: a wait that timed out
    expect((await gate(agent, { stop_hook_active: true }, { stateRoot, mailRoot })).reason).toBe(reasonWait(agent))
  })

  it('H1 sleep flag: the gate allows the stop and writes down; unread mail still wins', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    setSleepFlag(agent, 'test', stateRoot)
    const d = await gate(agent, {}, { stateRoot, mailRoot })
    expect(d.reason).toBeNull()
    expect(d.output).toEqual({})
    expect(readState(agent, stateRoot)!.state).toBe('down')
    drop(mailRoot, agent)
    expect((await gate(agent, {}, { stateRoot, mailRoot })).reason).toBe(REASON_UNREAD)
    expect(isAsleep(agent, stateRoot)).toBe(true)
  })

  it('H2: a turn that ended without a packet gets one from the hook (autoReport), once; a failed one falls back to the report reason', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    await setState(agent, 'working', { stateRoot, mailRoot, turn: true })
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'in_progress')`, [`t-${randomUUID().slice(0, 8)}`, agent])
    let calls = 0
    const autoReport = async () => {
      calls++
      await query(`INSERT INTO messages (sender, recipient, content_sha256, dedup_key, origin) VALUES ($1, 'desktop', $2, $2, $1)`, [agent, `sha-${randomUUID()}`])
      return true
    }
    const d = await gate(agent, {}, { stateRoot, mailRoot, exec: pool(), autoReport })
    expect(calls).toBe(1)
    expect(d.reason).toBe(reasonWait(agent))
    expect(d.note).toMatch(/auto status packet sent/)
    await gate(agent, { stop_hook_active: true }, { stateRoot, mailRoot, exec: pool(), autoReport })
    expect(calls).toBe(1) // a packet exists this turn: no second one

    const b = dirs()
    await setState(b.agent, 'working', { stateRoot: b.stateRoot, mailRoot: b.mailRoot, turn: true })
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'open', $2, 'in_progress')`, [`t-${randomUUID().slice(0, 8)}`, b.agent])
    const f = await gate(b.agent, {}, { stateRoot: b.stateRoot, mailRoot: b.mailRoot, exec: pool(), autoReport: async () => { throw new Error('no route') } })
    expect(f.reason).toBe(REASON_REPORT)
    expect(f.note).toMatch(/auto status packet failed/)
  })

  it('loop guard: the same unread reason twice in a row while continuing falls through to the mail wait (which returns at once)', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    drop(mailRoot, agent)
    const first = await gate(agent, { stop_hook_active: false }, { stateRoot, mailRoot })
    expect(first.reason).toBe(REASON_UNREAD)
    const second = await gate(agent, { stop_hook_active: true }, { stateRoot, mailRoot })
    expect(second.reason).toBe(reasonWait(agent))
    expect(second.note).toMatch(/loop guard/)
  })

  it('a DB failure falls back to the mailbox check and never throws', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const d = await gate(agent, {}, { stateRoot, mailRoot, exec: { query: async () => Promise.reject(new Error('down')) } })
    expect(d.reason).toBe(reasonWait(agent))
    expect(d.note).toMatch(/DB/)
  })
})

describe('bion mail wait', () => {
  it('returns at once when mail is already waiting', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const name = drop(mailRoot, agent)
    const r = await waitForMail(agent, 5, { stateRoot, mailRoot })
    expect(r.ids).toEqual([name.replace(/\.md$/, '')])
    expect(r.waitedMs).toBe(0)
  })

  it('blocks until a packet lands, in waiting-mail, then returns its id and writes working', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    mkdirSync(join(mailRoot, agent, 'proj', 'unread'), { recursive: true })
    const p = waitForMail(agent, 10, { stateRoot, mailRoot, pollMs: 100 })
    await new Promise((r) => setTimeout(r, 300))
    expect(readState(agent, stateRoot)!.state).toBe('waiting-mail')
    const name = drop(mailRoot, agent)
    const r = await p
    expect(r.timedOut).toBe(false)
    expect(r.ids).toEqual([name.replace(/\.md$/, '')])
    const st = readState(agent, stateRoot)!
    expect(st.state).toBe('working')
    expect(st.turn_started).toBeTruthy() // mail starts a new stretch of work that owes its own packet
    expect(st.last_wait_at).toBeTruthy()
  })

  it('times out cleanly with no mail', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const r = await waitForMail(agent, 1, { stateRoot, mailRoot, pollMs: 100 })
    expect(r.timedOut).toBe(true)
    expect(r.ids).toEqual([])
    expect(readState(agent, stateRoot)!.why).toMatch(/timed out/)
  })
})

describe('hook scoping', () => {
  it('only an interactive session (or a manual run) is the agent; claude -p sub-sessions are not', async () => {
    const { isPrimarySession, isMailWaitCall } = await import('../src/cli/hookInput.js')
    expect(isPrimarySession({})).toBe(true)
    expect(isPrimarySession({ CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(true)
    expect(isPrimarySession({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toBe(false)
    expect(isMailWaitCall({ tool_input: { command: 'bion mail wait kov --max 540' } })).toBe(true)
    expect(isMailWaitCall({ tool_input: { command: 'bion mail poll --as kov' } })).toBe(false)
    expect(isMailWaitCall({})).toBe(false)
  })
})
