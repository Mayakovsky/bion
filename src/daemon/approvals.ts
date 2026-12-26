import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseEnv } from 'dotenv'
import { stateDir } from '../core/agentState.js'
import { recordEvent } from '../core/events.js'
import { APPROVAL_DRILL, badAction, closeAsk, openAsks, readAsks, RESTART_DAEMON, restartedSince, safeLine, setPhone, type Ask } from '../core/lane.js'
import { follow, TIMES, type FollowTimes, type NtfyMessage, type Sink } from '../notify/mirror.js'
import { notifyForces, type NotifyInput, type NotifyOptions, type NotifyResult } from '../notify/ntfy.js'
import { logPush, pushForces } from '../notify/push.js'
import { repoPath } from '../paths.js'
import { restartOnTap } from './restart.js'
import { defaultSend, FULL_WAKE_AGENTS, sendPhoneAnswer } from './wake.js'

// Approval by a tap on Forces's phone (Desk directive R19, 26 Dec 2026).
//
// It is the only way a round reaches a person: nobody can type in a console the daemon opened. An ask that is not on the phone and not
// about to be is a fault; the heartbeat checker rings for it (unanswerable, core/lane.ts), so that also works with the daemon down.
//
//   1. A round asks for a push, a gh command or a daemon restart (`bion lane ask`). The daemon sends it to the phone with two buttons,
//      each with its own one-time token. For a push it first works out what that is now, commit and target. While a drill is open,
//      an agent's other asks wait for it.
//   2. The button makes the phone post its token to the approvals topic (BION_NTFY_APPROVALS in .env.local). Bion only ever reads that
//      topic: no code here or elsewhere posts to it.
//   3. The daemon follows the topic. YES runs what was shown: a push by commit id, and if anything about it has changed since, nothing
//      runs; a gh command word for word (what it names, a pull request say, can have changed); a restart once no round runs. NO refuses the ask. Either way both tokens are used up, the desk gets a mail and the phone gets the outcome.
//   4. A used, expired or unknown token does nothing and raises a FAULT on the phone.
//
// The tokens are in this process's memory and in the message on the phone, nowhere else: not in a file, the database, a log or the
// mirror. So no file can be edited into an approval. A restart forgets them, and open asks go to the phone again with new ones.
//
// WHAT THIS DOES NOT PROVE: that a person tapped. The token travels in the message, so any program that can read the phone topic could
// post it, and every program on this Windows account can read .env.local. This stops mistakes and stale answers, not a hostile program.

export const OFFER_MS = 4 * 60 * 60_000
const LOOK_MS = 3_000
const RETRY_MS = 60_000

type Push = (input: NotifyInput, dedupKey: string) => Promise<void>
export interface ApprovalOptions {
  signal: AbortSignal
  root?: string
  agents?: string[]
  /** The settings, read again every minute. */
  vars?: () => Record<string, string | undefined>
  offerMs?: number
  lookMs?: number
  times?: FollowTimes
  /** Sends the message with the buttons. */
  notify?: (input: NotifyInput, opts: NotifyOptions) => Promise<NotifyResult>
  /** Every other push. */
  push?: Push
  mail?: typeof defaultSend
  /** The mail about a tap, which the Desk chat is told of; every other mail here is silent. */
  answer?: typeof sendPhoneAnswer
  record?: typeof recordEvent
  /** Runs an approved gh command and returns its output; tests replace it. */
  gh?: (args: string[], cwd: string) => Promise<string>
  /** When this daemon started. */
  startedAt?: string
}

// ---------- what a push is, exactly ----------

export interface PushPlan { remote: string; url: string; sha: string; branch: string; old: string | null; commits: number | null; subject: string }

const exec = promisify(execFile)
async function git(cwd: string, args: string[], timeout = 30_000): Promise<string> {
  const { stdout } = await exec('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  return stdout.trim()
}
const tryGit = (cwd: string, args: string[]): Promise<string | null> => git(cwd, args).catch(() => null)

/** The one push `action` stands for right now. Throws when it is not one commit to one branch of a named remote. */
export async function planPush(action: string, cwd: string | null): Promise<PushPlan> {
  const m = badAction(action) ? null : /^git push ([\w-]+) ([\w./]+[\w./-]*)(?::([\w./]+[\w./-]*))?$/.exec(action)
  if (!m || m[1]!.startsWith('-') || !cwd) throw new Error('only "git push <remote> <commit or branch>[:<branch>]" in a named folder can be approved on the phone')
  const [, remote, src, dst] = m as unknown as [string, string, string, string | undefined]
  const sha = await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `${src}^{commit}`])
  if (!sha) throw new Error(`${src} is not a commit in ${cwd}`)
  if (!dst && (await tryGit(cwd, ['show-ref', '--verify', `refs/heads/${src}`])) === null) throw new Error(`${src} is not a branch; name the target: ${src}:<branch>`)
  const branch = (dst ?? src).replace(/^refs\/heads\//, '')
  if (branch.startsWith('refs/')) throw new Error('only a branch can be pushed to')
  const url = await tryGit(cwd, ['remote', 'get-url', '--push', remote])
  if (!url) throw new Error(`no remote ${remote} in ${cwd}`)
  const old = await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`])
  const there = !!old && (await tryGit(cwd, ['merge-base', '--is-ancestor', sha, old])) !== null // then the count below is 0
  if (old && !there && (await tryGit(cwd, ['merge-base', '--is-ancestor', old, sha])) === null) throw new Error(`${sha.slice(0, 7)} does not build on ${remote}/${branch}`)
  return { remote, url, sha, branch, old, commits: old ? Number(await git(cwd, ['rev-list', '--count', `${old}..${sha}`])) : null, subject: safeLine(await git(cwd, ['log', '-1', '--format=%s', sha]), 100) }
}
/** Host and path only: a remote's address can hold a login. */
const where = (url: string): string => url.replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]*@/, '').replace(/\.git$/, '')

async function runPush(cwd: string, p: PushPlan): Promise<string> {
  await git(cwd, ['push', '--no-follow-tags', p.remote, `${p.sha}:refs/heads/${p.branch}`], 5 * 60_000)
  const at = (await git(cwd, ['ls-remote', p.remote, `refs/heads/${p.branch}`])).split(/\s/)[0]
  if (at !== p.sha) throw new Error(`the push ran, but ${p.remote}/${p.branch} is at ${at?.slice(0, 7) || 'nothing'}`)
  return `Pushed ${p.old ? `${p.old.slice(0, 7)}..` : ''}${p.sha.slice(0, 7)} to ${p.remote}/${p.branch}${p.commits === null ? '' : `, ${p.commits} commits`}; checked on the remote.`
}

const THERE = 'Nothing to push: the remote already has this commit.'

async function runGh(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec('gh', args, { cwd, encoding: 'utf8', timeout: 10 * 60_000, windowsHide: true, maxBuffer: 1 << 24, env: { ...process.env, GH_PROMPT_DISABLED: '1' } })
  return stdout.trim()
}

/** What a YES sets off. */
type Plan = { kind: 'drill' } | { kind: 'restart' } | { kind: 'gh'; cwd: string } | { kind: 'push'; push: PushPlan }
async function planFor(ask: Ask): Promise<Plan> {
  if (ask.action === APPROVAL_DRILL) return { kind: 'drill' }
  if (ask.action === RESTART_DAEMON) return { kind: 'restart' }
  if (/^gh /.test(ask.action)) {
    const bad = badAction(ask.action) ?? (ask.cwd && existsSync(ask.cwd) ? null : 'a gh command needs an existing folder (--in)')
    if (bad) throw new Error(bad)
    return { kind: 'gh', cwd: ask.cwd! }
  }
  return { kind: 'push', push: await planPush(ask.action, ask.cwd) }
}
function shown(ask: Ask, plan: Plan): { title: string; what: string } {
  if (plan.kind === 'drill') return { title: `Test, please tap YES: ${ask.id}`, what: 'TEST. YES and NO both run nothing.' }
  if (plan.kind === 'restart') return { title: `Approve restart? ${ask.id}`, what: 'YES restarts the Bion daemon on this PC, once no round is running.' }
  if (plan.kind === 'gh') return { title: `Approve gh command? ${ask.id}`, what: `YES runs exactly: ${ask.action}\nin ${plan.cwd}` }
  const p = plan.push
  return { title: `Approve push? ${ask.id}`, what: `YES pushes ${p.commits === null ? '' : `${p.commits} commits, `}up to ${p.sha.slice(0, 7)} "${p.subject}", to ${p.branch} on ${where(p.url)}.` }
}

// ---------- the tokens ----------

interface Offer { agent: string; ask: Ask; plan: Plan; expires: number; yes: string; no: string }
type Verdict = { offer: Offer; yes: boolean } | { refused: string; ask?: string }

const hash = (s: string): string => createHash('sha256').update(s).digest('hex')

/** Everything that decides whether a tap counts. Memory only. */
export class Offers {
  private readonly open = new Map<string, Offer>()
  /** Token hash to the ask it was for and what became of it. */
  private readonly over = new Map<string, { ask: string; why: string }>()
  find(agent: string, id: string): Offer | undefined { return this.open.get(`${agent}/${id}`) }
  all(): Offer[] { return [...this.open.values()] }
  /** The two tokens. This is the only time they exist in the clear here. */
  make(agent: string, ask: Ask, plan: Plan, expires: number): { yes: string; no: string } {
    const yes = randomBytes(32).toString('base64url'), no = randomBytes(32).toString('base64url')
    this.open.set(`${agent}/${ask.id}`, { agent, ask, plan, expires, yes: hash(yes), no: hash(no) })
    return { yes, no }
  }
  end(o: Offer, why: string): void {
    this.open.delete(`${o.agent}/${o.ask.id}`)
    for (const h of [o.yes, o.no]) this.over.set(h, { ask: o.ask.id, why })
  }
  /** One tap. A token that counts is used up here, before anything runs. */
  take(token: string, tappedAt: number, now: number): Verdict {
    const h = hash(token.trim()), past = this.over.get(h)
    if (past) return { refused: past.why, ask: past.ask }
    const offer = this.all().find((o) => o.yes === h || o.no === h)
    if (!offer) return { refused: 'unknown token: not one of ours, or from before the daemon last started' }
    if (Math.max(tappedAt, now) >= offer.expires) { this.end(offer, 'expired'); return { refused: 'expired', ask: offer.ask.id } }
    this.end(offer, 'already used')
    return { offer, yes: offer.yes === h }
  }
}

/** Gives each message on the topic to `tap` once, also over a restart: a tap is noted on disk before it is acted on. */
class TapSink implements Sink {
  private seen: { newest: number; ids: string[] }
  constructor(private readonly path: string, private readonly tap: (m: NtfyMessage) => void) {
    try { this.seen = JSON.parse(readFileSync(path, 'utf8')) } catch { this.seen = { newest: Math.floor(Date.now() / 1000), ids: [] } }
  }
  since(): string { return String(this.seen.newest - 60) }
  first(): string { return this.since() }
  add(m: NtfyMessage): boolean {
    if (m.event !== 'message' || !m.id || this.seen.ids.includes(m.id)) return false
    const next = { newest: Math.max(this.seen.newest, m.time), ids: [...this.seen.ids, m.id].slice(-500) }
    writeFileSync(this.path, JSON.stringify(next) + '\n', 'utf8') // throws: then it is not acted on, and comes again
    this.seen = next
    this.tap(m)
    return true
  }
}

// ---------- the loop ----------

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((done) => {
  if (signal.aborted) return done()
  const end = (): void => { clearTimeout(timer); signal.removeEventListener('abort', end); done() }
  const timer = setTimeout(end, ms)
  signal.addEventListener('abort', end)
})

/** The approvals topic, or null when there is none or it is not one of its own. */
export function approvalsTopic(vars: Record<string, string | undefined>): string | null {
  const clean = (s: string): string => s.trim().replace(/\/+$/, '')
  const url = clean(vars.BION_NTFY_APPROVALS ?? '')
  if (!/^https?:\/\/[^/\s?#]+\/[\w-]{20,64}$/.test(url)) return null
  return Object.entries(vars).some(([k, v]) => /^BION_NTFY_(URL|TOPIC_)/.test(k) && v && clean(v) === url) ? null : url
}

/** Offers open asks to the phone and acts on the taps, until `signal`. Never throws. */
export async function runApprovals(o: ApprovalOptions): Promise<void> {
  const { root, signal } = o, offers = new Offers()
  const agents = o.agents ?? Object.keys(FULL_WAKE_AGENTS)
  const vars = o.vars ?? (() => parseEnv(readFileSync(repoPath('.env.local'))))
  const notify = o.notify ?? notifyForces, push: Push = o.push ?? pushForces, mail = o.mail ?? defaultSend, answer = o.answer ?? sendPhoneAnswer, record = o.record ?? recordEvent
  const gh = o.gh ?? runGh, startedAt = o.startedAt ?? new Date(Date.now() - process.uptime() * 1000).toISOString()
  const retryAt = new Map<string, number>()
  const stream: { stop?: AbortController } = {}
  let topic: string | null = null, ready = false, readAt = 0, saidNone = false
  let queue: Promise<void> = Promise.resolve()

  /** Error names and our own words only; a network error can hold the address. */
  const problem = (what: string) => (err: unknown): void => console.error(`[approvals] ${what} failed: ${(err as { code?: string })?.code ?? (err as Error)?.name ?? 'Error'}`)
  const log = async (ask: string, what: string): Promise<void> => {
    const at = new Date().toISOString()
    console.log(`[approvals] ${ask}: ${what}`)
    try { mkdirSync(stateDir(root), { recursive: true }); appendFileSync(join(stateDir(root), 'approvals.log'), `${at} ${ask} ${what}\n`, 'utf8') } catch (err) { problem('log')(err) }
    await record({ kind: 'approval', source: 'daemon:approvals', payload: { ask, what, at }, dedupKey: `approval:${ask}:${at}:${what}` }).catch(problem('event'))
  }
  const tell = (title: string, message: string, key: string, priority = 4): Promise<void> => push({ title, message, priority, tags: ['bion', ...(priority > 4 ? ['warning'] : [])] }, `approval:${key}`)
  const about = (offer: Offer, outcome: string, result: string): Record<string, string> => ({ request: `${offer.ask.id}: ${offer.ask.action}`, outcome, result, 'asked-by': offer.ask.from })
  /** What a tap came to. The mail first: its notice must be there when the push is marked as sent. */
  const answered = async (m: NtfyMessage, offer: Offer, outcome: string, result: string, title: string, message: string, priority?: number): Promise<void> => {
    await answer(offer.agent, `Phone answer to ${offer.ask.id}: ${outcome}. See result.`, about(offer, outcome, result), `approval:done:${m.id}`).catch(problem('mail'))
    await tell(title, message, `done:${m.id}`, priority)
  }

  /** Closed without a tap: what it asks for is so already. */
  const already = async (agent: string, ask: Ask, why: string): Promise<void> => {
    closeAsk(agent, ask.id, 'done', why, root)
    await log(ask.id, `closed without a tap: ${why}`)
    await mail(agent, 'report', `${ask.id} is closed; nothing was left to do. See result.`, { request: `${ask.id}: ${ask.action}`, outcome: 'done', result: why }).catch(problem('mail'))
  }

  const act = async (m: NtfyMessage): Promise<void> => {
    const v = offers.take(m.message ?? '', m.time * 1000, Date.now())
    if ('refused' in v) {
      const ask = v.ask ?? 'unknown ask'
      await log(ask, `FAULT: tap refused (${v.refused})`)
      return tell('Bion approval FAULT', `A tap for ${ask} was refused: ${v.refused}. It started nothing. If you did not tap just now, tell the Desk.`, `fault:${m.id}`, 5)
    }
    const { offer, yes } = v, { agent, ask, plan } = offer
    await log(ask.id, `${yes ? 'YES' : 'NO'} from the phone, tapped ${new Date(m.time * 1000).toISOString()}`)
    const now = readAsks(agent, root).find((a) => a.id === ask.id)
    if (!yes && now?.status === 'open') {
      closeAsk(agent, ask.id, 'refused', 'Forces tapped NO on the phone.', root)
      return answered(m, offer, 'refused', 'Forces tapped NO on the phone.', 'Bion: refused', `${ask.id} is refused. Nothing ran.`)
    }
    let result: string
    try {
      if (now?.status !== 'open' || now.action !== ask.action || now.cwd !== ask.cwd) throw new Error('the request was closed or changed after it was sent to the phone')
      if (plan.kind === 'drill') result = 'Drill passed: the tap came back and was accepted. Nothing was run.'
      else if (plan.kind === 'restart') {
        restartOnTap(agent, ask.id, ask.from, root)
        result = 'The daemon restarts as soon as no round is running; a mail follows.'
      } else if (plan.kind === 'gh') result = `gh ran without an error. Its last words: ${safeLine((await gh(ask.action.split(/ +/).slice(1), plan.cwd)).slice(-300), 300) || '(none)'}`
      else {
        const p = await planPush(ask.action, ask.cwd), was = plan.push
        if (p.sha !== was.sha || p.branch !== was.branch || p.url !== was.url) throw new Error('the commit or its target changed after it was sent to the phone')
        result = p.commits === 0 ? THERE : await runPush(ask.cwd!, p)
      }
    } catch (err) {
      const said = yes ? 'YES' : 'NO'
      // git's own words are on stderr; `message` would repeat the whole command
      const why = safeLine((err as { stderr?: string }).stderr?.trim() || (err as Error).message, 300)
      await log(ask.id, `NOT done: ${why}`)
      try { setPhone(agent, ask.id, 'spent', root) } catch (e) { problem('ask')(e) }
      return answered(m, offer, 'failed', `Forces tapped ${said} on the phone, but: ${why}`, yes ? 'Bion: approved, but NOT done' : 'Bion: NO came too late', `${ask.id}: ${why}`, 5)
    }
    await log(ask.id, result)
    try { closeAsk(agent, ask.id, 'done', `Forces tapped YES on the phone. ${result}`, root) } catch (err) { problem('ask')(err) }
    return answered(m, offer, 'done', `Forces tapped YES on the phone. ${result}`, 'Bion: done', `${ask.id}: ${result}`)
  }

  const offer = async (agent: string, ask: Ask, url: string): Promise<void> => {
    const key = `${agent}/${ask.id}`
    if ((retryAt.get(key) ?? 0) > Date.now()) return
    if (restartedSince(ask, startedAt)) return already(agent, ask, `The daemon has restarted since this was asked (at ${startedAt}).`)
    let plan: Plan
    try { plan = await planFor(ask) } catch (err) {
      const why = safeLine((err as Error).message, 300)
      setPhone(agent, ask.id, 'spent', root)
      await log(ask.id, `FAULT: not sent to the phone: ${why}`)
      return mail(agent, 'blocked', `${ask.id} cannot go to the phone, so nobody can answer it. See result.`, { request: `${ask.id}: ${ask.action}`, outcome: 'not offered', result: why }).catch(problem('mail'))
    }
    if (plan.kind === 'push' && plan.push.commits === 0) return already(agent, ask, THERE)
    const expires = Date.now() + (o.offerMs ?? OFFER_MS), until = new Date(expires).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    // ours first, the asker's words last and named as such
    const { title, what } = shown(ask, plan)
    const t = offers.make(agent, ask, plan, expires), made = offers.find(agent, ask.id)!
    const input: NotifyInput = { title, message: `${what}\nGood until ${until}.\n${agent} says: ${safeLine(ask.why, 600)}`, priority: 5, tags: ['bion', 'question'] }
    const button = (label: string, body: string) => ({ action: 'http' as const, label, url, method: 'POST' as const, body, clear: true })
    let r: NotifyResult | null = null
    try { r = await notify(input, { actions: [button('YES', t.yes), button('NO', t.no)] }) } catch (err) { problem('push')(err) }
    if (!r?.sent) {
      offers.end(made, 'never sent properly') // it may have arrived all the same: a tap on it must not count, the next one replaces it
      retryAt.set(key, Date.now() + RETRY_MS)
      logPush(input, r?.dryRun ? 'dry-run (BION_NTFY_URL not set)' : `not sent (${r?.status ?? 'no answer'}), trying again in a minute`, root)
      return
    }
    logPush(input, `sent (${r.status})`, root)
    setPhone(agent, ask.id, 'offered', root)
    await log(ask.id, `on the phone until ${new Date(expires).toISOString()}: ${plan.kind === 'push' ? `${ask.action} = ${plan.push.sha.slice(0, 12)} to ${plan.push.remote}/${plan.push.branch}` : ask.action}`)
  }

  const look = async (): Promise<void> => {
    if (Date.now() - readAt >= (o.times ?? TIMES).rereadMs) {
      readAt = Date.now()
      const next = approvalsTopic(vars())
      if (next !== topic) {
        stream.stop?.abort(); stream.stop = undefined; ready = false; topic = next
        for (const x of offers.all()) { offers.end(x, 'the approvals topic changed'); setPhone(x.agent, x.ask.id, 'wanted', root) }
      }
      if (!topic && !saidNone) { saidNone = true; console.log('[approvals] off: no usable BION_NTFY_APPROVALS in .env.local') }
      if (topic && !stream.stop) {
        const mine = stream.stop = new AbortController()
        mkdirSync(stateDir(root), { recursive: true })
        const sink = new TapSink(join(stateDir(root), 'approvals-seen.json'), (m) => { queue = queue.then(() => act(m)).catch(problem('tap')) }) // one at a time
        console.log('[approvals] following the approvals topic')
        void follow({ label: 'approvals', url: topic }, sink, { fetchImpl: fetch, times: o.times ?? TIMES, signal: AbortSignal.any([signal, mine.signal]), status: (p) => { if (p.streamAt && !mine.signal.aborted) ready = true } })
          .catch((err) => { problem('stream')(err); if (stream.stop === mine) { stream.stop = undefined; ready = false; readAt = 0 } })
      }
    }
    if (!topic || !ready) return // no buttons before someone listens
    for (const x of offers.all()) {
      const a = readAsks(x.agent, root).find((y) => y.id === x.ask.id)
      if (a?.status !== 'open') { offers.end(x, `the request is already ${a?.status ?? 'gone'}`); continue }
      if (Date.now() < x.expires) continue
      offers.end(x, 'expired')
      setPhone(x.agent, x.ask.id, 'expired', root)
      await log(x.ask.id, 'expired without a tap')
      await mail(x.agent, 'report', `No phone answer to ${x.ask.id}: expired. See result.`, about(x, 'expired', `No tap in time. Nothing ran. To send it again: bion lane phone ${x.agent} ${x.ask.id}`)).catch(problem('mail'))
    }
    for (const agent of agents) {
      const open = openAsks(agent, root), drills = open.filter((a) => a.action === APPROVAL_DRILL)
      // no `phone` yet: asked for a window before this existed; it goes to the phone like the rest
      for (const a of drills.length ? drills : open) if ((!a.phone || a.phone === 'wanted' || a.phone === 'offered') && !offers.find(agent, a.id)) await offer(agent, a, topic)
    }
  }

  while (!signal.aborted) {
    // in the same queue as the taps, so an offer is never judged half made
    queue = queue.then(look).catch(problem('look'))
    await queue
    await pause(o.lookMs ?? LOOK_MS, signal)
  }
  stream.stop?.abort()
  await queue
}
