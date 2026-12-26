import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { repoPath } from '../src/paths.js'
import { sendMail } from '../src/cli/mail.js'
import { KovAdapter, query, routePacket } from '../src/index.js'

const src = repoPath('src')
const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => ({ f: relative(src, join(src, f)).replaceAll('\\', '/'), text: readFileSync(join(src, f), 'utf8') }))
/** Modules whose code (comments aside) matches. */
const having = (re: RegExp): string[] => files.filter(({ text }) => re.test(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, ''))).map(({ f }) => f).sort()

describe('every message passes the policy table', () => {
  it('there is one door: nobody else writes a message row, a publish intent or a mail file', () => {
    expect(having(/INSERT INTO messages/i)).toEqual(['core/send.ts'])
    expect(having(/core\/send\.js|from '\.\/send\.js'/)).toEqual(['core/routing.ts'])
    expect(having(/enqueueOutbox\(\s*\{\s*kind: 'publish'/)).toEqual(['core/routing.ts'])
    expect(having(/\b(writePacket|stagePacket|publishStaged|publishBodyToPath)\b/)).toEqual(['db/outbox.ts', 'mailbox/mailbox.ts'])
    // whoever builds a path into the mailbox: the door, the reader of queries, the Stop gate that reads the newest file
    const paths = having(/mailboxRoot\(|'\.bion', 'mail'/)
    expect(paths).toEqual(['core/gate.ts', 'core/queryState.ts', 'core/routing.ts', 'mailbox/mailbox.ts'])
    for (const f of paths.filter((x) => x !== 'mailbox/mailbox.ts')) expect(files.find((x) => x.f === f)!.text, f).not.toMatch(/writeFileSync|renameSync|appendFileSync|copyFileSync|createWriteStream|writeFile\(/)
  })
  it('a message of no class is refused at each door, and leaves no row', async () => {
    const count = async (): Promise<string> => (await query<{ n: string }>(`SELECT count(*)::text AS n FROM messages WHERE summary = 'policy-refusal-test'`)).rows[0]!.n
    const base = { from: 'kov3', to: 'desktop3', refs: [], fields: { a: 'b' }, summary: 'policy-refusal-test' }
    await expect(sendMail({ ...base, intent: 'all-good' })).rejects.toThrow(/REFUSED, nothing was sent: the intent "all-good" is in no class/)
    const packet = { sender: 'kov3', recipient: 'kov', origin: 'kov3', summary: 'policy-refusal-test' }
    for (const body of ['just words', '@intent all-good\n@field a=b\n']) {
      await expect(routePacket({ ...packet, body })).rejects.toThrow(/REFUSED/)
      await expect(new KovAdapter().dispatch({ ...packet, body })).rejects.toThrow(/REFUSED/)
    }
    expect(await count()).toBe('0')
  })
})
