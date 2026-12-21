import { describe, it, expect } from 'vitest'
import { liveNotifyLine, runLiveNotify, type SendArgs } from '../src/cli/mail.js'

const base: SendArgs = { from: 'kov', to: 'desktop', intent: 'report', refs: [], fields: {}, note: 'all done' }

describe('live-notify: content mails only (Desk 11 Dec spec)', () => {
  it('content intents to desktop, desktop2, desktop3 or desktop4 get one line: the mail id and its note', () => {
    for (const intent of ['report', 'answer', 'question', 'blocked', 'need', 'ready', 'done']) {
      for (const to of ['desktop', 'desktop2', 'desktop3', 'desktop4']) {
        expect(liveNotifyLine({ ...base, intent, to }, 'abcdef12-3456')).toBe(`[kov] mail abcdef12 (${intent}): all done`)
      }
    }
  })
  it('never for ack, status, or any other intent (hook and daemon packets are status)', () => {
    for (const intent of ['ack', 'status', 'go', 'directive', 'sleep', 'working', 'waiting']) {
      expect(liveNotifyLine({ ...base, intent }, 'x')).toBeNull()
      expect(liveNotifyLine({ ...base, from: 'kov3', to: 'desktop3', intent }, 'x')).toBeNull()
    }
  })
  it('mail to Kov, or from Desktop, needs no live-notify', () => {
    expect(liveNotifyLine({ ...base, to: 'kov' }, 'x')).toBeNull()
    expect(liveNotifyLine({ ...base, from: 'desktop', to: 'desktop2' }, 'x')).toBeNull()
    expect(liveNotifyLine({ ...base, to: 'kov3' }, 'x')).toBeNull()
    expect(liveNotifyLine({ ...base, from: 'desktop3', to: 'desktop' }, 'x')).toBeNull()
  })
  it('no note falls back to the intent; quotes and newlines are flattened', () => {
    expect(liveNotifyLine({ ...base, note: undefined }, 'id')).toBe('[kov] mail id (report): report')
    expect(liveNotifyLine({ ...base, note: 'a "b"\nc' }, 'id')).toBe('[kov] mail id (report): a  b c')
  })
  it('BION_LIVE_NOTIFY=off skips the UI (tests and sub-sessions only)', () => {
    process.env.BION_LIVE_NOTIFY = 'off'
    try { expect(runLiveNotify('x').ok).toBe(true) } finally { delete process.env.BION_LIVE_NOTIFY }
  })
})

