import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gate, waitForMail, setState, readState, query, pool, REASON_UNREAD, REASON_REPORT } from '../src/index.js'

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
    expect(d2.reason).toBeNull()
    expect(readState(agent, stateRoot)!.state).toBe('idle')
  })

  it('nothing pending: allows the stop and writes idle', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const d = await gate(agent, { session_id: 's9' }, { stateRoot, mailRoot, exec: pool() })
    expect(d.reason).toBeNull()
    expect(d.output).toEqual({})
    const s = readState(agent, stateRoot)!
    expect(s.state).toBe('idle')
    expect(s.session_id).toBe('s9')
  })

  it('loop guard: the same reason twice in a row while already continuing lets the agent stop', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    drop(mailRoot, agent)
    const first = await gate(agent, { stop_hook_active: false }, { stateRoot, mailRoot })
    expect(first.reason).toBe(REASON_UNREAD)
    const second = await gate(agent, { stop_hook_active: true }, { stateRoot, mailRoot })
    expect(second.reason).toBeNull()
    expect(second.note).toMatch(/loop guard/)
  })

  it('a DB failure falls back to the mailbox check and never throws', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const d = await gate(agent, {}, { stateRoot, mailRoot, exec: { query: async () => Promise.reject(new Error('down')) } })
    expect(d.reason).toBeNull()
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
    expect(readState(agent, stateRoot)!.state).toBe('working')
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
