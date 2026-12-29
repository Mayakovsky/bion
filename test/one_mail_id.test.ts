import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { liveNotifyLine, pollMail, sendMail, type SendArgs } from '../src/cli/mail.js'
import { listBox } from '../src/mailbox/mailbox.js'
import { findStalls } from '../src/notify/stall.js'
import { query } from '../src/index.js'

// 29 Dec 2026: the chat line quoted the message id and the alarm the file name, so one mail read as two (Desk mails 84e194e6, bd948e4b).
const mail = (over: Partial<SendArgs> = {}): SendArgs => ({ from: 'kov3', to: 'desktop3', intent: 'need', refs: [], fields: { 'sent-by': 'kov3/test', at: `${Date.now()}-${Math.random()}` }, note: 'one id', ...over })
const box = (): { root: string; mailRoot: string } => { const root = mkdtempSync(join(tmpdir(), 'bion-one-id-')); return { root, mailRoot: join(root, 'mail') } }

describe('one mail, one id', () => {
  it('the row, the file, the chat line and the stall alarm carry the same id, and the file keeps it when it is read', async () => {
    const { root, mailRoot } = box(), args = mail(), since = Date.now() - 60_000
    const { message, path } = await sendMail(args, { mailRoot })
    expect(basename(path)).toBe(`${message.id}.md`)
    expect(listBox('desktop3', 'unread', mailRoot)).toEqual([path])
    expect((await query<{ body_path: string }>('SELECT body_path FROM messages WHERE id = $1', [message.id])).rows[0]!.body_path).toBe(path)
    const stall = findStalls(since, { root, mailRoot }).find((s) => s.leg === 'mail' || s.leg === 'agent')!
    expect(stall.key).toBe(message.id)
    expect(stall.what).toContain(message.id.slice(0, 8))
    expect(liveNotifyLine(args, message.id)).toContain(message.id.slice(0, 8))
    const { consumed } = await pollMail({ as: 'desktop3' }, { mailRoot })
    expect(consumed.map((c) => [c.message.id, basename(c.path)])).toEqual([[message.id, `${message.id}.md`]])
  })
  it('holds in a project box, and a repeated mail points at the first file', async () => {
    const { mailRoot } = box(), args = mail({ project: 'one-id' })
    const first = await sendMail(args, { mailRoot }), again = await sendMail(args, { mailRoot })
    expect(basename(first.path)).toBe(`${first.message.id}.md`)
    expect(existsSync(first.path)).toBe(true)
    expect(again).toMatchObject({ deduped: true, path: first.path, message: { id: first.message.id } })
    expect(listBox('desktop3', 'unread', mailRoot)).toHaveLength(1)
  })
})
