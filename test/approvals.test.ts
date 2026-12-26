import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addAsk, closeAsk, readAsks, setPhone } from '../src/core/lane.js'
import { approvalsTopic, planPush, runApprovals, type ApprovalOptions } from '../src/daemon/approvals.js'
import { notifyForces, type NotifyInput, type NtfyAction } from '../src/notify/ntfy.js'

// The whole way, on a stand-in for ntfy: the message with its buttons, the phone's own request, and a real push to a bare repo.
const SECRET = 'approvals-topic-nobody-may-see-4711'
const until = async (ok: () => boolean, ms = 15_000): Promise<void> => {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error('never happened'); await new Promise((r) => setTimeout(r, 10)) }
}
let kept: { id: string; time: number; event: string; message: string }[] = [], methods: string[] = []
const streams = new Set<ServerResponse>()
let server: Server, url = '', root = '', repo = '', bare = '', stop: AbortController, done: Promise<void>
let offers: { input: NotifyInput; actions: NtfyAction[] }[] = [], pushes: NotifyInput[] = [], mails: { agent: string; fields: Record<string, string> }[] = [], said: string[] = []
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const commit = (name: string): string => { writeFileSync(join(repo, name), name); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', name); return git(repo, 'rev-parse', 'HEAD') }
const remoteHead = (): string => git(bare, 'rev-parse', 'main')

function start(over: Partial<ApprovalOptions> = {}): void {
  stop = new AbortController()
  done = runApprovals({
    signal: stop.signal, root, agents: ['kov3'], lookMs: 10, times: { idleMs: 5_000, maxPauseMs: 60, firstPauseMs: 10, rereadMs: 40 }, vars: () => ({ BION_NTFY_APPROVALS: url }),
    notify: async (input, o) => { offers.push({ input, actions: o.actions! }); return { sent: true, dryRun: false, status: 200 } },
    push: async (i) => { pushes.push(i) }, mail: async (agent, _i, _n, fields) => { mails.push({ agent, fields }) }, record: (async () => ({})) as never, ...over,
  })
}
/** What the phone does with a button. */
const tap = (label: string, n = offers.length - 1): Promise<unknown> => { const a = offers[n]!.actions.find((x) => x.label === label)!; return fetch(a.url, { method: a.method, body: a.body }) }
const ask = (action = 'git push origin main') => addAsk('kov3', { action, cwd: repo, why: 'because', from: 'kov3/round x' }, root)
const get = (id: string) => readAsks('kov3', root).find((a) => a.id === id)!
const faults = (): NotifyInput[] => pushes.filter((p) => /FAULT/.test(p.title))

beforeEach(async () => {
  kept = []; methods = []; offers = []; pushes = []; mails = []; said = []
  root = mkdtempSync(join(tmpdir(), 'bion-appr-')); repo = mkdtempSync(join(tmpdir(), 'bion-repo-')); bare = mkdtempSync(join(tmpdir(), 'bion-bare-'))
  for (const m of ['log', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a) => { said.push(a.join(' ')) })
  git(bare, 'init', '-q', '--bare', '-b', 'main'); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'remote', 'add', 'origin', bare)
  commit('one'); git(repo, 'push', '-q', 'origin', 'main'); commit('two')
  server = createServer((q, s) => {
    const u = new URL(q.url!, 'http://x')
    if (q.method === 'POST') {
      let body = ''
      q.on('data', (c) => { body += c }).on('end', () => {
        const m = { id: `m${kept.length}`, time: Math.floor(Date.now() / 1000), event: 'message', message: body }
        kept.push(m); for (const x of streams) x.write(JSON.stringify(m) + '\n'); s.end('{}')
      })
      return
    }
    methods.push(q.method!)
    const old = kept.filter((m) => m.time >= Number(u.searchParams.get('since'))).map((m) => JSON.stringify(m) + '\n').join('')
    if (u.searchParams.has('poll')) return void s.end(old)
    s.write(JSON.stringify({ id: 'o', time: 1, event: 'open' }) + '\n' + old)
    streams.add(s); s.on('close', () => streams.delete(s))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${SECRET}`
})
afterEach(async () => { stop?.abort(); await done; server.closeAllConnections(); server.close(); vi.restoreAllMocks() })

describe('a tap on the phone', () => {
  it('YES runs exactly the push it showed, once; a second tap is a fault', async () => {
    const a = ask(), sha = git(repo, 'rev-parse', 'HEAD')
    start()
    await until(() => get(a.id).phone === 'offered')
    expect(offers[0]!.input.title).toBe(`Approve push? ${a.id}`)
    expect(offers[0]!.input.message).toMatch(new RegExp(`^YES pushes 1 commits, up to ${sha.slice(0, 7)} "two", to main on `))
    expect(remoteHead()).not.toBe(sha)
    await tap('YES')
    await until(() => mails.length === 1)
    expect(remoteHead()).toBe(sha)
    expect(get(a.id)).toMatchObject({ status: 'done' })
    expect(mails[0]).toMatchObject({ agent: 'kov3', fields: { outcome: 'done' } })
    await tap('YES'); await tap('NO')
    await until(() => faults().length === 2)
    expect(faults()[0]!.message).toMatch(/already used/)
    expect(mails).toHaveLength(1)
  })
  it('NO refuses the ask and nothing is pushed', async () => {
    const a = ask(), before = remoteHead()
    start()
    await until(() => offers.length === 1)
    await tap('NO')
    await until(() => mails.length === 1)
    expect(get(a.id)).toMatchObject({ status: 'refused' })
    expect(remoteHead()).toBe(before)
  })
  it('an unknown and an expired token do nothing and fault', async () => {
    const a = ask(), before = remoteHead()
    start({ offerMs: 300 })
    await until(() => offers.length === 1)
    await fetch(url, { method: 'POST', body: 'made-up' })
    await until(() => faults().length === 1)
    expect(faults()[0]!.message).toMatch(/unknown token/)
    await until(() => get(a.id).phone === 'expired')
    await tap('YES')
    await until(() => faults().length === 2)
    expect(faults()[1]!.message).toMatch(/expired/)
    expect(remoteHead()).toBe(before)
    expect(offers).toHaveLength(1) // not sent again by itself
    setPhone('kov3', a.id, 'wanted', root)
    await until(() => offers.length === 2)
  })
  it('a branch that moved after the message is not pushed', async () => {
    const a = ask(), before = remoteHead()
    start()
    await until(() => offers.length === 1)
    commit('three')
    await tap('YES')
    await until(() => mails.length === 1)
    expect(mails[0]!.fields).toMatchObject({ outcome: 'failed', result: expect.stringMatching(/changed after/) })
    expect(remoteHead()).toBe(before)
    expect(get(a.id)).toMatchObject({ status: 'open', phone: 'spent' })
  })
  it('an ask answered in the window no longer counts on the phone', async () => {
    const a = ask(), before = remoteHead()
    start({ lookMs: 300 })
    await until(() => offers.length === 1)
    closeAsk('kov3', a.id, 'refused', 'no', root)
    await tap('YES')
    await until(() => pushes.length > 0)
    expect(remoteHead()).toBe(before)
  })
  it('after a restart the old buttons are dead, the ask is sent again, and old taps are not read twice', async () => {
    const a = ask()
    start()
    await until(() => get(a.id).phone === 'offered')
    await fetch(url, { method: 'POST', body: 'made-up' })
    await until(() => faults().length === 1)
    stop.abort(); await done
    start()
    await until(() => offers.length === 2)
    await tap('YES', 0)
    await until(() => faults().length === 2)
    expect(get(a.id).status).toBe('open')
    await tap('YES', 1)
    await until(() => get(a.id).status === 'done')
    expect(faults()).toHaveLength(2)
  })
  it('a drill goes the whole way and runs nothing', async () => {
    const a = ask('approval-drill'), before = remoteHead()
    start()
    await until(() => offers.length === 1)
    expect(offers[0]!.input.message).toMatch(/^TEST/)
    await tap('YES')
    await until(() => get(a.id).status === 'done')
    expect(get(a.id).result).toMatch(/Drill passed/)
    expect(remoteHead()).toBe(before)
  })
  it('a message that did not go out leaves no token that counts', async () => {
    ask()
    start({ notify: async (input, o) => { offers.push({ input, actions: o.actions! }); return { sent: false, dryRun: false, status: 429 } } })
    await until(() => offers.length === 1)
    await until(() => streams.size === 1)
    await tap('YES')
    await until(() => faults().length === 1)
  })
  it('the topic and the tokens are in no file and no log, and bion only reads the topic', async () => {
    const a = ask()
    start()
    await until(() => get(a.id).phone === 'offered')
    await tap('YES')
    await until(() => mails.length === 1)
    const all = readdirSync(root).map((f) => readFileSync(join(root, f), 'utf8')).join('\n') + said.join('\n') + JSON.stringify([pushes, mails, offers[0]!.input])
    for (const s of [SECRET, ...offers[0]!.actions.map((x) => x.body)]) expect(all).not.toContain(s)
    expect(existsSync(join(root, 'approvals.log'))).toBe(true)
    expect(new Set(methods)).toEqual(new Set(['GET']))
  })
})

describe('what goes to the phone', () => {
  it('is only a push of one commit to one branch that builds on what is there', async () => {
    const sha = git(repo, 'rev-parse', 'HEAD')
    expect(await planPush(`git push origin ${sha.slice(0, 7)}:main`, repo)).toMatchObject({ sha, branch: 'main', commits: 1 })
    for (const bad of ['git push', 'git push origin', 'git push --all origin', 'git push origin main --tags', 'git push origin main:refs/tags/x', `git push origin ${sha.slice(0, 7)}`, 'git push nowhere main', 'gh pr merge 1', 'git push --receive-pack=x main'])
      await expect(planPush(bad, repo), bad).rejects.toThrow()
    git(repo, 'checkout', '-q', '--orphan', 'other'); git(repo, 'commit', '-q', '-m', 'other')
    await expect(planPush('git push origin other:main', repo)).rejects.toThrow(/does not build on/)
  })
  it('asks made before this existed, and gh or restarts, stay in the window', () => {
    expect(ask('gh run watch').phone).toBeUndefined()
    expect(ask('restart-daemon').phone).toBeUndefined()
    expect(ask().phone).toBe('wanted')
  })
  it('the topic must be long and its own', () => {
    expect(approvalsTopic({ BION_NTFY_APPROVALS: url })).toBe(url)
    for (const v of [{}, { BION_NTFY_APPROVALS: 'https://ntfy.sh/short' }, { BION_NTFY_APPROVALS: url, BION_NTFY_URL: `${url}/` }]) expect(approvalsTopic(v)).toBeNull()
  })
  it('the buttons travel in a header', async () => {
    let headers: Record<string, string> = {}
    const actions: NtfyAction[] = [{ action: 'http', label: 'YES', url: 'https://x.example/t', method: 'POST', body: 'b', clear: true }]
    await notifyForces({ title: 't', message: 'm' }, { url: 'https://x.example/a', actions, fetchImpl: async (_u, i) => { headers = i.headers as never; return { ok: true, status: 200 } } })
    expect(JSON.parse(headers.Actions!)).toEqual(actions)
  })
})
