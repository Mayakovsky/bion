import { describe, it, expect } from 'vitest'
import { liveNotifyLine, runLiveNotify, type SendArgs } from '../src/cli/mail.js'

const base: SendArgs = { from: 'kov', to: 'desktop', intent: 'report', refs: [], fields: {}, note: 'all done' }

describe('live-notify on every send to Desktop (Forces 11 Dec)', () => {
  it('every intent to desktop or desktop2 gets a line carrying the mail id and the note', () => {
    for (const intent of ['status', 'ack', 'answer', 'report', 'question']) {
      for (const to of ['desktop', 'desktop2']) {
        const line = liveNotifyLine({ ...base, intent, to }, 'abcdef12-3456')
        expect(line).toBe(`[kov live-notify] mail abcdef12 (${intent}): all done`)
      }
    }
  })
  it('mail to Kov, or from Desktop, needs no live-notify', () => {
    expect(liveNotifyLine({ ...base, to: 'kov' }, 'x')).toBeNull()
    expect(liveNotifyLine({ ...base, from: 'desktop', to: 'desktop2' }, 'x')).toBeNull()
  })
  it('no note falls back to the intent; quotes and newlines are flattened', () => {
    expect(liveNotifyLine({ ...base, note: undefined }, 'id')).toBe('[kov live-notify] mail id (report): report')
    expect(liveNotifyLine({ ...base, note: 'a "b"\nc' }, 'id')).toBe('[kov live-notify] mail id (report): a  b c')
  })
  it('BION_LIVE_NOTIFY=off skips the UI (tests and sub-sessions only)', () => {
    process.env.BION_LIVE_NOTIFY = 'off'
    try { expect(runLiveNotify('x').ok).toBe(true) } finally { delete process.env.BION_LIVE_NOTIFY }
  })
})
