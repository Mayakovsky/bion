import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  sendMail, pollMail, query, readState, patchState, setState, pool,
  kovWatchTick, createKovWatchState, projectSlug, resetKovScanCache, parseWaitArgs,
} from '../src/index.js'

// §7.4 directives are tasks, end to end through `bion mail send` / `poll` / `state` / a report packet;
// plus §7.0.3 / §7.1 the daemon's kov watch.

async function task(id: string): Promise<{ status: string; owner: string; message_ref: string } | undefined> {
  const r = await query<{ status: string; owner: string; message_ref: string }>(
    `SELECT status, owner, message_ref FROM tasks WHERE id = $1`,
    [id],
  )
  return r.rows[0]
}

describe('directive tasks through bion mail', () => {
  it('directive -> queued, poll -> claimed, working -> in_progress, done report -> done', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const note = `task flow ${randomUUID()}`
    const sent = await sendMail({ from: 'desktop', to: 'kov', intent: 'directive', refs: ['doc.md'], fields: {}, note, project: 'proj' }, { mailRoot })
    expect(sent.task?.status).toBe('queued')
    const id = sent.task!.id
    expect((await task(id))!.message_ref).toBe(sent.message.id)
    expect((await task(id))!.owner).toBe('kov')

    const polled = await pollMail({ as: 'kov' }, { mailRoot })
    expect(polled.consumed.map((c) => c.message.id)).toContain(sent.message.id)
    expect((await task(id))!.status).toBe('claimed')
    expect(readState('kov')!.current_task?.id).toBe(id)

    await setState('kov', 'working', { mailRoot, exec: pool() })
    expect((await task(id))!.status).toBe('in_progress')

    const report = await sendMail(
      { from: 'kov', to: 'desktop', intent: 'done', refs: [`mail ${sent.message.id}`], fields: {}, note: `done ${note}`, project: 'proj' },
      { mailRoot },
    )
    expect(report.closed?.map((t) => t.id)).toEqual([id])
    expect((await task(id))!.status).toBe('done')
    expect(readState('kov')!.current_task).toBeNull()
  })

  it('a blocked report parks the task; a non-directive intent creates none', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const d = await sendMail({ from: 'desktop', to: 'kov', intent: 'fix', refs: ['doc.md'], fields: {}, note: `fix ${randomUUID()}` }, { mailRoot })
    await pollMail({ as: 'kov' }, { mailRoot })
    await sendMail({ from: 'kov', to: 'desktop', intent: 'blocked', refs: [], fields: { task: d.task!.id }, note: `blocked ${randomUUID()}` }, { mailRoot })
    expect((await task(d.task!.id))!.status).toBe('blocked')

    const n = await sendMail({ from: 'desktop', to: 'kov', intent: 'ack', refs: ['doc.md'], fields: {}, note: `ack ${randomUUID()}` }, { mailRoot })
    expect(n.task).toBeUndefined()
    patchState('kov', { current_task: null })
  })

  it('parseWaitArgs takes the agent positionally and defaults --max to 540', () => {
    expect(parseWaitArgs(['kov'])).toEqual({ agent: 'kov', max: 540 })
    expect(parseWaitArgs(['kov', '--max', '30'])).toEqual({ agent: 'kov', max: 30 })
    expect(() => parseWaitArgs([])).toThrow(/usage/)
  })
})

describe('daemon kov watch', () => {
  function setup(): { projectsRoot: string; stateRoot: string; agent: string; cwd: string; log: string } {
    const projectsRoot = mkdtempSync(join(tmpdir(), 'bion-proj-'))
    const stateRoot = mkdtempSync(join(tmpdir(), 'bion-st-'))
    const agent = `t-${randomUUID().slice(0, 8)}`
    const cwd = `C:\\Users\\someone\\dev-${agent}`
    const dir = join(projectsRoot, projectSlug(cwd))
    mkdirSync(dir, { recursive: true })
    const log = join(dir, 'session.jsonl')
    const line = JSON.stringify({
      requestId: `req-${randomUUID()}`, sessionId: 's1', timestamp: new Date().toISOString(),
      message: { model: 'claude-x', usage: { input_tokens: 3, output_tokens: 5 } },
    })
    writeFileSync(log, line + '\n')
    return { projectsRoot, stateRoot, agent, cwd, log }
  }

  it('projectSlug matches Claude Code folder names', () => {
    expect(projectSlug('C:\\Users\\kidco\\dev')).toBe('C--Users-kidco-dev')
  })

  it('scans on the timer (recording cost.kov) and not again before the interval', async () => {
    resetKovScanCache()
    const s = setup()
    const ws = createKovWatchState()
    const t1 = await kovWatchTick(ws, { projectsRoot: s.projectsRoot, stateRoot: s.stateRoot, agent: s.agent, scanIntervalMs: 60_000 })
    expect(t1.scanned).toBe(true)
    const t2 = await kovWatchTick(ws, { projectsRoot: s.projectsRoot, stateRoot: s.stateRoot, agent: s.agent, scanIntervalMs: 60_000 })
    expect(t2.scanned).toBe(false)
    const r = await query(`SELECT 1 FROM events WHERE kind = 'cost.kov' AND trigger_class = $1`, [projectSlug(s.cwd)])
    expect(r.rowCount).toBe(1)
  })

  it('records one agent.state.mismatch when the hooks say idle but the log is busy for > 2 min', async () => {
    const s = setup()
    await setState(s.agent, 'idle', { stateRoot: s.stateRoot, cwd: s.cwd })
    const ws = createKovWatchState()
    const o = { projectsRoot: s.projectsRoot, stateRoot: s.stateRoot, agent: s.agent, scanIntervalMs: 1e12 }
    ws.lastScanAt = Date.now()
    const now = Date.now()
    const a = await kovWatchTick(ws, o, now)
    expect(a.mismatch).toBe(true)
    expect(a.recorded).toBe(false)
    utimesSync(s.log, new Date(), new Date()) // still busy
    const b = await kovWatchTick(ws, o, now + 121_000 - 60_000) // log mtime within 90 s of "now"
    expect(b.mismatch).toBe(true)
    const c = await kovWatchTick(ws, { ...o, activeWindowMs: 10 * 60_000 }, now + 125_000)
    expect(c.recorded).toBe(true)
    const r = await query(`SELECT 1 FROM events WHERE kind = 'agent.state.mismatch' AND payload->>'agent' = $1`, [s.agent])
    expect(r.rowCount).toBe(1)
    const d = await kovWatchTick(ws, { ...o, activeWindowMs: 10 * 60_000 }, now + 130_000)
    expect(d.recorded).toBe(false) // once per episode
    expect(readState(s.agent, s.stateRoot)!.state).toBe('idle')
  })
})
