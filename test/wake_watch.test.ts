import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setSleepFlag } from '../src/core/agentState.js'
import { headerLine, lastResult, LineTail, newestLog, readResult } from '../src/core/wakeLog.js'
import { patchWakeRecord } from '../src/core/wakeRecord.js'
import { clean, onceClock, render, view, watch } from '../src/cli/watch.js'

// Wake visibility (Forces, 21 Dec 2026): transcripts plus one viewer console per Kov. No database.

const tmp = () => mkdtempSync(join(tmpdir(), 'bion-watch-'))
const say = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n'
const done = JSON.stringify({ type: 'result', is_error: false, result: 'ok', duration_ms: 125_000, num_turns: 9, total_cost_usd: 1.5 }) + '\n'

function lane() {
  const opts = { dir: tmp(), stateRoot: tmp(), mailRoot: tmp() }
  let text = ''
  const w = watch('kov3', (s) => { text += s }, opts)
  return {
    opts,
    tick: () => { text = ''; w.tick(); return text },
    start: (stamp: string) => {
      const log = join(opts.dir, `kov3-2026-12-21T${stamp}-00-000Z.log`)
      writeFileSync(log, headerLine('kov3', 'msg-1', '2026-12-21T17:25:00Z'))
      patchWakeRecord('kov3', { run: { pid: process.pid, startedAt: new Date().toISOString(), maxRunMs: 3_600_000, profile: 'full', sessionId: 's', log, ids: [], task: 'msg-1' } }, opts.stateRoot)
      return log
    },
    end: () => patchWakeRecord('kov3', { run: undefined }, opts.stateRoot),
  }
}

describe('the transcript', () => {
  it('kov does not pick up kov2 files; the newest wins', () => {
    const d = tmp()
    for (const n of ['kov-2026-12-20T01.log', 'kov-2026-12-21T01.log', 'kov2-2026-12-22T01.log']) writeFileSync(join(d, n), '')
    expect(newestLog('kov', d)).toBe(join(d, 'kov-2026-12-21T01.log'))
    expect(newestLog('kov3', d)).toBeNull()
  })

  it('only a line of type result ends a round, not text that mentions one; found at the end of a large file', () => {
    expect(lastResult(say('the "result" is good'))).toBeNull()
    const p = join(tmp(), 'big.log')
    writeFileSync(p, say('é'.repeat(700_000)))
    expect(readResult(p)).toBeNull()
    appendFileSync(p, done)
    expect(readResult(p)!.num_turns).toBe(9)
  })

  it('a half-written line waits, also when cut inside a character', () => {
    const p = join(tmp(), 'a.log'), b = Buffer.from('één\n')
    writeFileSync(p, b.subarray(0, 1))
    const t = new LineTail(p)
    expect(t.read()).toEqual([])
    appendFileSync(p, b.subarray(1))
    expect(t.read()).toEqual(['één'])
    expect(t.read()).toEqual([])
  })
})

describe('the console', () => {
  it('streams a round, gives the idle banner once, then streams the next round in the same window', () => {
    const l = lane()
    expect(l.tick()).toMatch(/KOV3 IDLE\nNo round recorded yet\nNow: waiting for mail/)
    expect(l.tick()).toBe('')
    const log = l.start('17-25')
    expect(l.tick()).toMatch(/Round started.*task msg-1[\s\S]*\x1b\]0;Kov3: working\x07/)
    appendFileSync(log, say('first'))
    expect(l.tick()).toBe('\nfirst\n')
    appendFileSync(log, say('last words') + done)
    // the result line ends it, even before the daemon has noticed
    expect(l.tick()).toMatch(/last words[\s\S]*Last round: .*finished after 2 min, 9 turns, \$1\.50[\s\S]*Kov3: idle/)
    l.end()
    expect(l.tick()).toBe('')
    l.start('18-25')
    expect(l.tick()).toMatch(/Round started/)
  })

  it('a round on record with a live process is running, whoever restarted; one that vanished without a result was cut off', () => {
    const l = lane(), log = l.start('17-25')
    l.tick()
    expect(view('kov3', l.opts)).toMatchObject({ running: true, log })
    l.end()
    expect(l.tick()).toMatch(/cut off before it finished/)
  })

  it('a round that came and went between two looks is shown; one from before the window opened is only summed up', () => {
    const l = lane()
    appendFileSync(l.start('16-00'), say('old round') + done); l.end()
    const opened = l.tick()
    expect(opened).toMatch(/Last round/)
    expect(opened).not.toMatch(/old round/)
    appendFileSync(l.start('17-00'), say('quick round') + done); l.end()
    expect(l.tick()).toMatch(/quick round/)
  })

  it('a one-round window closes 5 minutes after its round, not during the next one, and after a minute if none began', () => {
    const over = onceClock()
    expect([over(false, 0), over(true, 5_000), over(true, 900_000), over(false, 901_000), over(false, 1_200_000)]).toEqual([false, false, false, false, false])
    expect(over(true, 1_200_500)).toBe(false)
    expect([over(false, 1_300_000), over(false, 1_599_000), over(false, 1_600_000)]).toEqual([false, false, true])
    const none = onceClock()
    expect([none(false, 0), none(false, 59_000), none(false, 60_000)]).toEqual([false, false, true])
  })

  it('says why it is idle: mail waiting, held, failed, asleep', () => {
    const l = lane(), s = l.opts.stateRoot
    const now = () => view('kov3', l.opts).banner
    mkdirSync(join(l.opts.mailRoot, 'kov3', 'unread'), { recursive: true })
    writeFileSync(join(l.opts.mailRoot, 'kov3', 'unread', `${randomUUID()}.md`), '@intent directive\n')
    expect(now()).toMatch(/1 unread mail, waiting for the daemon/)
    patchWakeRecord('kov3', { hold: { ids: [], task: null, at: '', by: 'session', why: 'needs the screen' } }, s)
    expect(now()).toMatch(/needs a person: needs the screen/)
    patchWakeRecord('kov3', { fail: { count: 1, until: new Date().toISOString(), why: 'usage limit reached' } }, s)
    expect(now()).toMatch(/last wake failed: usage limit/)
    setSleepFlag('kov3', 't', s)
    expect(now()).toMatch(/asleep/)
  })

  it('tool output cannot drive the console, and long output is cut', () => {
    expect(clean('a\x1b[2Jb\x1b]0;evil\x07c\x07\x9bd')).toBe('abcd')
    const r = render(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'l1\nl2\nl3\nl4\nl5' }] } }))
    expect(r).toMatch(/l3\n.*2 more lines/)
    expect(r).not.toMatch(/l4/)
    expect(render(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -la', description: 'List files' } }] } }))).toMatch(/Bash.*List files.*ls -la/)
    expect(render('Invalid API key')).toMatch(/Invalid API key/)
  })
})
