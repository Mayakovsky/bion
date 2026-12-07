import { describe, it, expect } from 'vitest'
import { reopenTask } from '../src/cli/task.js'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  sendMail, pollMail, formatPollResult, collectAgentStatus, formatAgentStatus, query, readState, patchState, setState, pool,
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

  const directive = async (mailRoot: string) => {
    const d = await sendMail({ from: 'desktop', to: 'kov', intent: 'directive', refs: ['doc.md'], fields: {}, note: `d ${randomUUID()}` }, { mailRoot })
    const polled = await pollMail({ as: 'kov' }, { mailRoot })
    return { id: d.task!.id, fileId: basename(d.path, '.md'), messageId: d.message.id, rendered: formatPollResult(polled) }
  }
  const report = (mailRoot: string, intent: string, refs: string[], fields: Record<string, string> = {}) =>
    sendMail({ from: 'kov', to: 'desktop', intent, refs, fields, note: `r ${randomUUID()}` }, { mailRoot })

  it('poll prints the task id', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const d = await directive(mailRoot)
    expect(d.rendered).toContain(`task: ${d.id} (claimed)`)
    await report(mailRoot, 'done', [], { task: d.id })
  })

  it('closes by packet file id, in the task field or in refs, full or short', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const a = await directive(mailRoot)
    const b = await directive(mailRoot)
    const c = await directive(mailRoot)
    const ra = await report(mailRoot, 'done', [], { task: `msg-${a.fileId.slice(0, 8)}` })
    expect(ra.closed?.map((t) => t.id)).toEqual([a.id])
    const rb = await report(mailRoot, 'done', [b.fileId])
    expect(rb.closed?.map((t) => t.id)).toEqual([b.id])
    const rc = await report(mailRoot, 'closed', [`msg ${c.messageId.slice(0, 8)}`])
    expect(rc.closed?.map((t) => t.id)).toEqual([c.id])
    expect((await task(c.id))!.status).toBe('done')
  })

  it('task reopen puts a closed task back to in_progress and refuses an open one', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const d = await directive(mailRoot)
    await expect(reopenTask(d.id)).rejects.toThrow('not done or blocked')
    await report(mailRoot, 'done', [], { task: d.id })
    expect((await reopenTask(d.id)).status).toBe('in_progress')
    await report(mailRoot, 'done', [], { task: d.id })
  })

  it('a done report closes only the first open task its refs name; the rest stay open', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const a = await directive(mailRoot)
    const b = await directive(mailRoot)
    const r = await report(mailRoot, 'done', [a.fileId, b.fileId])
    expect(r.closed?.map((t) => t.id)).toEqual([a.id])
    expect((await task(b.id))!.status).toBe('claimed')
    await report(mailRoot, 'done', [], { task: b.id })
  })

  it('warns and closes nothing when the named task or refs match nothing', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const d = await directive(mailRoot)
    const bad = await report(mailRoot, 'done', [], { task: 'msg-00000000' })
    expect(bad.closed).toEqual([])
    expect(bad.warning).toContain('msg-00000000')
    const refs = await report(mailRoot, 'blocked', [randomUUID()])
    expect(refs.closed).toEqual([])
    expect(refs.warning).toContain(d.id)
    expect((await task(d.id))!.status).toBe('claimed')
    await report(mailRoot, 'done', [], { task: d.id })
    const again = await report(mailRoot, 'done', [], { task: d.id })
    expect(again.warning).toContain('already closed')
  })

  it('next keeps the task open', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const d = await directive(mailRoot)
    const n = await report(mailRoot, 'next', [d.messageId], { task: d.id })
    expect(n.closed).toBeUndefined()
    expect((await task(d.id))!.status).toBe('claimed')
    await report(mailRoot, 'done', [], { task: d.id })
  })

  it('status shows the open task with its age from creation, not the agent-state time', async () => {
    const mailRoot = mkdtempSync(join(tmpdir(), 'bion-dt-'))
    const d = await directive(mailRoot)
    const data = await collectAgentStatus('kov')
    expect(data.task?.id).toBe(d.id)
    const old = { ...data, task: { ...data.task!, created: new Date(Date.now() - 7 * 3600_000) } }
    expect(formatAgentStatus(old)).toContain(`${d.id} (claimed, created 7h ago)`)
    await report(mailRoot, 'done', [], { task: d.id })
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
