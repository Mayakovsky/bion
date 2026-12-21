import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readdirSync, existsSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createDesktopMailServer } from '../src/index.js'
import { desktopIdentity } from '../src/mcp/desktopMail.js'
import { sendMail, pollMail } from '../src/cli/mail.js'

// Addendum 1 (FX Lab R2): a second Desktop identity. Each Desktop's mail tools act for one identity per server process;
// an unconfigured server stays plain `desktop`; the two boxes never consume each other's packets.

const text = (r: any) => (r.content as { text: string }[]).map((c) => c.text).join('\n')
async function client(identity?: string) {
  const server = createDesktopMailServer(identity ? { identity } : {})
  const c = new Client({ name: 'test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([c.connect(a), server.connect(b)])
  return c
}
const unread = (root: string, box: string) => (existsSync(join(root, box, 'unread')) ? readdirSync(join(root, box, 'unread')).filter((f) => f.endsWith('.md')) : [])

describe('desktop2 identity', () => {
  let root: string
  const orig = process.env.BION_MAIL_ROOT
  beforeEach(() => { root = join(tmpdir(), `bion-d2-${randomUUID()}`); process.env.BION_MAIL_ROOT = root })
  afterEach(() => { if (orig === undefined) delete process.env.BION_MAIL_ROOT; else process.env.BION_MAIL_ROOT = orig })

  it('the server identity comes from BION_AGENT, defaulting to desktop', () => {
    expect(desktopIdentity({})).toBe('desktop')
    expect(desktopIdentity({ BION_AGENT: 'desktop2' })).toBe('desktop2')
    expect(desktopIdentity({ BION_AGENT: 'desktop3' })).toBe('desktop3')
    expect(desktopIdentity({ BION_AGENT: 'desktop4' })).toBe('desktop4')
    expect(desktopIdentity({ BION_AGENT: 'kov' })).toBe('desktop') // not a Desktop identity: ignored
  })

  it('a packet to desktop2 lands in desktop2/unread; polling as desktop leaves it; desktop2 consumes only its own', async () => {
    const note = `d2-${randomUUID().slice(0, 8)}`
    await sendMail({ from: 'kov2', to: 'desktop2', intent: 'status', refs: [], fields: { topic: 'd2' }, note })
    await sendMail({ from: 'kov', to: 'desktop', intent: 'status', refs: [], fields: { topic: 'd1' }, note })
    expect(unread(root, 'desktop2')).toHaveLength(1)
    expect(unread(root, 'desktop')).toHaveLength(1)

    const asDesktop = await pollMail({ as: 'desktop' })
    expect(asDesktop.consumed).toHaveLength(1)
    expect(unread(root, 'desktop2')).toHaveLength(1) // untouched

    const asDesktop2 = await pollMail({ as: 'desktop2' })
    expect(asDesktop2.consumed).toHaveLength(1)
    expect(asDesktop2.consumed[0]!.message.recipient).toBe('desktop2')
    expect(unread(root, 'desktop2')).toHaveLength(0)
  })

  it('the MCP tools send as and poll for the configured identity; unconfigured stays desktop', async () => {
    const d2 = await client('desktop2')
    const sent = await d2.callTool({ name: 'send_mail', arguments: { recipient: 'desktop2', intent: 'status', fields: { topic: 'd2-mcp' }, note: `self ${randomUUID().slice(0, 6)}` } })
    expect(text(sent)).toMatch(/^sent:/); expect(unread(root, "desktop2")).toHaveLength(1)
    const polled = await d2.callTool({ name: 'poll_mail', arguments: {} })
    expect(text(polled)).toMatch(/consumed/)
    const plain = await client()
    const { tools } = await plain.listTools()
    expect(tools.find((t) => t.name === 'send_mail')!.description).toContain('"desktop"')
  })

  it('desktop3 (Northing): a packet from kov3 lands only in desktop3/unread; desktop and desktop2 never consume it', async () => {
    const note = `d3-${randomUUID().slice(0, 8)}`
    await sendMail({ from: 'kov3', to: 'desktop3', intent: 'status', refs: [], fields: { topic: 'd3' }, note })
    expect(unread(root, 'desktop3')).toHaveLength(1)
    expect((await pollMail({ as: 'desktop' })).consumed).toHaveLength(0)
    expect((await pollMail({ as: 'desktop2' })).consumed).toHaveLength(0)
    expect(unread(root, 'desktop3')).toHaveLength(1) // untouched
    const asDesktop3 = await pollMail({ as: 'desktop3' })
    expect(asDesktop3.consumed).toHaveLength(1)
    expect(asDesktop3.consumed[0]!.message.recipient).toBe('desktop3')
    expect(unread(root, 'desktop3')).toHaveLength(0)
  })

  it('desktop4 (Emote Design Suite): a packet from kov4 lands only in desktop4/unread; desktop, desktop2 and desktop3 never consume it', async () => {
    const note = `d4-${randomUUID().slice(0, 8)}`
    await sendMail({ from: 'kov4', to: 'desktop4', intent: 'status', refs: [], fields: { topic: 'd4' }, note })
    expect(unread(root, 'desktop4')).toHaveLength(1)
    expect((await pollMail({ as: 'desktop' })).consumed).toHaveLength(0)
    expect((await pollMail({ as: 'desktop2' })).consumed).toHaveLength(0)
    expect((await pollMail({ as: 'desktop3' })).consumed).toHaveLength(0)
    expect(unread(root, 'desktop4')).toHaveLength(1) // untouched
    const asDesktop4 = await pollMail({ as: 'desktop4' })
    expect(asDesktop4.consumed).toHaveLength(1)
    expect(asDesktop4.consumed[0]!.message.recipient).toBe('desktop4')
    expect(unread(root, 'desktop4')).toHaveLength(0)
  })
})
