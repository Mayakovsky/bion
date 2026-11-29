import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setState, readState, patchState, statePath, query, pool } from '../src/index.js'
import type { Executor } from '../src/db/pool.js'

// §7.1 `bion state`: the file is always written atomically; an agent.state event only lands when
// something changed; a DB failure never throws and is logged once; claimed -> in_progress on working.

function dirs(): { stateRoot: string; mailRoot: string; agent: string } {
  return {
    stateRoot: mkdtempSync(join(tmpdir(), 'bion-st-')),
    mailRoot: mkdtempSync(join(tmpdir(), 'bion-mail-')),
    agent: `t-${randomUUID().slice(0, 8)}`,
  }
}

async function stateEvents(agent: string): Promise<{ payload: Record<string, unknown> }[]> {
  const r = await query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM events WHERE kind = 'agent.state' AND payload->>'agent' = $1 ORDER BY ts`,
    [agent],
  )
  return r.rows
}

describe('bion state (agentState.setState)', () => {
  it('writes the file atomically and records one event per change, not per hook', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const opts = { stateRoot, mailRoot, exec: pool(), session: 'sess-1', cwd: 'C:\\work' }

    const a = await setState(agent, 'up', opts)
    expect(a.evented).toBe(true)
    const b = await setState(agent, 'working', { ...opts, tool: 'Bash', turn: true })
    expect(b.changed).toBe(true)
    const c = await setState(agent, 'working', { ...opts, tool: 'Read' }) // same state: file only
    expect(c.changed).toBe(false)
    expect(c.evented).toBe(false)

    const f = readState(agent, stateRoot)!
    expect(f.state).toBe('working')
    expect(f.last_tool).toBe('Read')
    expect(f.session_id).toBe('sess-1')
    expect(f.cwd).toBe('C:\\work')
    expect(f.turn_started).toBe(b.state.since)
    expect(f.since).toBe(b.state.since) // unchanged by the second working
    expect(readdirSync(stateRoot).filter((n) => n.endsWith('.tmp'))).toEqual([]) // no stray temp files

    const ev = await stateEvents(agent)
    expect(ev.map((e) => e.payload.state)).toEqual(['up', 'working'])
    expect(ev[1]!.payload.session_id).toBe('sess-1')
  })

  it('counts unread packets on disk across flat and per-project boxes', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    mkdirSync(join(mailRoot, agent, 'unread'), { recursive: true })
    mkdirSync(join(mailRoot, agent, 'proj', 'unread'), { recursive: true })
    writeFileSync(join(mailRoot, agent, 'unread', 'a.md'), 'x')
    writeFileSync(join(mailRoot, agent, 'proj', 'unread', 'b.md'), 'y')
    const r = await setState(agent, 'idle', { stateRoot, mailRoot })
    expect(r.state.unread_count).toBe(2)
  })

  it('a DB failure never throws: the file is written and the error logged once', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const broken: Executor = { query: async () => Promise.reject(new Error('db down')) }
    const r1 = await setState(agent, 'working', { stateRoot, mailRoot, exec: broken })
    expect(r1.dbError).toMatch(/db down/)
    expect(readState(agent, stateRoot)!.state).toBe('working')
    await setState(agent, 'idle', { stateRoot, mailRoot, exec: broken })
    const log = readdirSync(stateRoot).filter((n) => n.endsWith('.log'))
    expect(log).toEqual([`${agent}.log`])
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(join(stateRoot, `${agent}.log`), 'utf8').trim().split('\n')).toHaveLength(1)
  })

  it('a hanging DB is cut off by the timeout', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const hang: Executor = { query: () => new Promise(() => {}) }
    const t0 = Date.now()
    const r = await setState(agent, 'working', { stateRoot, mailRoot, exec: hang, dbTimeoutMs: 150 })
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(r.dbError).toMatch(/timed out/)
  })

  it('the first working after a claim moves the task to in_progress', async () => {
    const { stateRoot, mailRoot, agent } = dirs()
    const id = `t-task-${randomUUID().slice(0, 8)}`
    await query(`INSERT INTO tasks (id, title, owner, status) VALUES ($1, 'claimed task', $2, 'claimed')`, [id, agent])
    patchState(agent, { current_task: { id, status: 'claimed', message_ref: null, since: new Date().toISOString() } }, stateRoot)
    const r = await setState(agent, 'working', { stateRoot, mailRoot, exec: pool() })
    expect(r.state.current_task?.status).toBe('in_progress')
    const t = await query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [id])
    expect(t.rows[0]!.status).toBe('in_progress')
    expect(statePath(agent, stateRoot)).toContain(agent)
  })
})
