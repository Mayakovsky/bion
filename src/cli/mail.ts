import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { closePool } from '../db/pool.js'
import { pointer, serialize, parse, validate } from '../comms/protocol.js'
import { KovAdapter } from '../adapters/kov.js'
import { DesktopAdapter } from '../adapters/desktop.js'
import { isValidProjectName, listBox, RESERVED_BOX_NAMES } from '../mailbox/mailbox.js'
import type { AgentAdapter, DispatchResult, PollResult } from '../adapters/types.js'
import { claimTaskForMessage, closeTasksForReport, createDirectiveTask, reclaimTasks, DIRECTIVE_INTENTS, CLOSING_INTENTS } from '../core/directiveTasks.js'
import { clearSleepFlag, patchState, readState, setSleepFlag, stateDir, unreadCount } from '../core/agentState.js'
import { waitForMail } from '../core/gate.js'
import { pool } from '../db/pool.js'
import { basename } from 'node:path'
import { deskFor } from '../core/hookPackets.js'
import { patchWakeRecord, readWakeRecord } from '../core/wakeRecord.js'
import { callerFromEnv, claimLane, tag, type Caller } from '../core/lane.js'
import { pushForces } from '../notify/push.js'
import { policyFor } from '../comms/policy.js'
import { forcesWaitError } from '../comms/forcesWait.js'
import { delivered, hold, patchHeld } from '../notify/delivery.js'

// `bion mail send` / `bion mail poll` — CLI over the mailbox that already exists
// (src/mailbox/mailbox.ts, src/adapters/*.ts). Same argv-parsing approach as `bion task`
// (src/cli/task.ts): `--flag value` pairs, bare `--flag` reads as 'true', everything else positional.
// `--field k=v` is repeatable and collects into a fields map (task.ts's flags are single-value only).

export interface ParsedMailArgv {
  positional: string[]
  flags: Record<string, string>
  fields: Record<string, string>
}

export function parseMailArgv(argv: string[]): ParsedMailArgv {
  const positional: string[] = []
  const flags: Record<string, string> = {}
  const fields: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--field') {
      const kv = argv[++i]
      if (kv === undefined) throw new Error('--field requires a k=v argument')
      const eq = kv.indexOf('=')
      if (eq <= 0) throw new Error(`--field must be k=v, got "${kv}"`)
      fields[kv.slice(0, eq).trim()] = kv.slice(eq + 1).trim()
    } else if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = 'true'
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags, fields }
}

export interface SendArgs {
  from: string
  to: string
  intent: string
  refs: string[]
  fields: Record<string, string>
  note?: string
  thread?: string
  type?: string
  summary?: string
  /** Mailbox scoping. Omitted → unscoped, the historical flat shape. */
  project?: string
}

const SEND_USAGE =
  'usage: bion mail send --from <kov|kov2|kov3|kov4|desktop|desktop2|desktop3|desktop4> --to <kov|kov2|kov3|kov4|desktop|desktop2|desktop3|desktop4> --intent <opcode> ' +
  '[--refs a,b,c] [--field k=v ...] [--note "<text>"] [--thread <id>] [--type <type>] [--summary <text>] ' +
  '[--project <id>]'

export function parseSendArgs(argv: string[]): SendArgs {
  const { flags, fields } = parseMailArgv(argv)
  if (!flags.from) throw new Error(SEND_USAGE)
  if (!flags.to) throw new Error('--to is required')
  if (!flags.intent) throw new Error('--intent is required')
  if (flags.project !== undefined && !isValidProjectName(flags.project)) {
    throw new Error(
      `--project cannot be one of the reserved box names (${[...RESERVED_BOX_NAMES].join(', ')}) — got "${flags.project}"`,
    )
  }
  return {
    from: flags.from,
    to: flags.to,
    intent: flags.intent,
    refs: flags.refs ? flags.refs.split(',').map((s) => s.trim()).filter(Boolean) : [],
    fields,
    note: flags.note,
    thread: flags.thread,
    type: flags.type,
    summary: flags.summary,
    project: flags.project,
  }
}

export interface PollArgs {
  as: string
}

export function parsePollArgs(argv: string[]): PollArgs {
  const { flags } = parseMailArgv(argv)
  if (!flags.as) throw new Error('usage: bion mail poll --as <kov|kov2|kov3|kov4|desktop|desktop2|desktop3|desktop4>')
  return { as: flags.as }
}

/** Implementer instances: `kov`, plus `kov2` (Desktop's FX Lab partner, migration 0014), `kov3` (Northing, migration 0016) and `kov4` (Emote Design Suite, migration 0019). */
export const IMPLEMENTER_IDS = ['kov', 'kov2', 'kov3', 'kov4'] as const
/** Desktop identities: `desktop` (the final10 loop), plus `desktop2` (the FX Lab conversation, migration 0015), `desktop3` (Northing, migration 0017) and `desktop4` (Emote Design Suite, migration 0020). */
export const DESKTOP_IDS = ['desktop', 'desktop2', 'desktop3', 'desktop4'] as const

function adapterFor(id: string, mailRoot?: string): AgentAdapter {
  if ((IMPLEMENTER_IDS as readonly string[]).includes(id)) return new KovAdapter({ mailRoot, id })
  if ((DESKTOP_IDS as readonly string[]).includes(id)) return new DesktopAdapter({ mailRoot, id })
  throw new Error(`unknown agent id "${id}" — expected one of ${[...IMPLEMENTER_IDS, ...DESKTOP_IDS].join(', ')}`)
}

export interface SendOptions {
  mailRoot?: string
  /** Outbox key of a phone push with the same news. */
  pushKey?: string
  /** The sender types the notice itself in this time; without it the daemon's next tick does. */
  typingMs?: number
}
/** `line`: what the Desk chat is owed, on record as a held notice. */
export type SentMail = DispatchResult & { line?: string }

/**
 * Build the envelope via pointer()/serialize(), validate() it (hard stop on failure — no dispatch,
 * so no file written and no DB row created), then dispatch on the RECIPIENT's adapter (dispatch()
 * throws if packet.recipient !== that adapter's id, so --to must resolve the right instance).
 */
export async function sendMail(args: SendArgs, opts: SendOptions = {}): Promise<SentMail> {
  policyFor(args.intent) // unknown: refused before anything is written
  // `stop` is an order to the daemon (daemon/stop.ts), not reading matter: only an agent's own Desk gives it, and every one counts, so two alike are never taken for one
  if (args.intent === 'stop') {
    if (!(IMPLEMENTER_IDS as readonly string[]).includes(args.to)) throw new Error(`mail send: ${args.to} has no rounds to stop`)
    if (args.from !== deskFor(args.to)) throw new Error(`mail send: only ${deskFor(args.to)} may stop ${args.to}`)
    args = { ...args, type: 'stop', fields: { ...args.fields, at: new Date().toISOString() } }
  }
  const wrong = (DESKTOP_IDS as readonly string[]).includes(args.from) ? forcesWaitError(args.fields) : null
  if (wrong) throw new Error(`mail send: ${wrong}. Nothing was sent`)
  const msg = pointer(args.intent, { refs: args.refs, fields: args.fields, note: args.note })
  const v = validate(msg)
  if (!v.ok) throw new Error(`mail send: validation failed — ${v.errors.join('; ')}`)

  const body = serialize(msg)
  const recipient = adapterFor(args.to, opts.mailRoot)
  const result: SentMail = await recipient.dispatch({
    sender: args.from,
    recipient: args.to,
    body,
    origin: args.from,
    thread: args.thread,
    type: args.type,
    summary: args.summary,
    project: args.project,
  })
  if (result.deduped) return result

  // Every mail the Desk chat is to be told of, whoever sends it and by whatever door, is owed its line from here on: on disk before
  // anything is typed. "off" must not count as told, so then nothing goes on record and the backstop says so.
  const id = result.message.id, line = liveNotifyLine(args, id)
  if (line && process.env.BION_LIVE_NOTIFY !== 'off') {
    result.line = line
    const now = Date.now()
    hold({ id, from: args.from, to: args.to, intent: args.intent, line, at: new Date(now).toISOString(), pushKey: opts.pushKey ?? undeliveredKey(id), packet: basename(result.path), ...(opts.typingMs ? { busyUntil: now + opts.typingMs } : {}) })
  }

  // Comms hardening H1: a `sleep` packet from a Desktop identity lets the implementer stop (gate) and keeps the daemon from waking it;
  // any other packet to it ends the sleep.
  if ((IMPLEMENTER_IDS as readonly string[]).includes(args.to)) {
    if (args.intent === 'sleep' && (DESKTOP_IDS as readonly string[]).includes(args.from)) setSleepFlag(args.to, `sleep from ${args.from}: ${args.note ?? ''}`.trim())
    else if (args.intent !== 'stop') clearSleepFlag(args.to) // a stop must not wake a sleeper
  }

  // Directives are tasks (§7.4): a directive-class packet queues one for its recipient; a done/closed/
  // blocked report from the sender closes or blocks the sender's own task.
  if (DIRECTIVE_INTENTS.has(args.intent)) {
    result.task = await createDirectiveTask(result.message, args.intent, args.note)
  }
  if (CLOSING_INTENTS[args.intent] && (args.fields.task || !args.fields['sent-by']?.endsWith('/daemon'))) { // the daemon's "blocked" is about a restart or an ask, not about the task at hand
    const r = await closeTasksForReport(args.from, args.intent, { task: args.fields.task, refs: args.refs })
    result.closed = r.closed
    result.warning = r.warning
    const cur = readState(args.from)?.current_task
    if (cur && r.closed.some((t) => t.id === cur.id)) patchState(args.from, { current_task: null })
  }
  return result
}

export async function pollMail(args: PollArgs, opts: { mailRoot?: string } = {}): Promise<PollResult> {
  const self = adapterFor(args.as, opts.mailRoot)
  const result = await self.pollStatus()
  // Consumption claims the task each directive created (§7.4); the newest claim becomes current.
  for (const c of result.consumed) {
    const t = await claimTaskForMessage(c.message.id)
    if (t) {
      c.task = t
      patchState(args.as, {
        current_task: { id: t.id, status: t.status, message_ref: t.message_ref, since: new Date().toISOString() },
      })
    }
  }
  // a round the Desk stopped left its task in the queue
  const again = readWakeRecord(args.as).requeued
  if (again?.length) {
    result.requeued = await reclaimTasks(args.as, again)
    patchWakeRecord(args.as, { requeued: undefined })
    const t = result.requeued[0]
    if (t && !result.consumed.some((c) => c.task)) patchState(args.as, { current_task: { id: t.id, status: t.status, message_ref: t.message_ref, since: new Date().toISOString() } })
  }
  patchState(args.as, { unread_count: unreadCount(args.as, opts.mailRoot) })
  return result
}

export interface WaitArgs {
  agent: string
  max: number
}

export function parseWaitArgs(argv: string[]): WaitArgs {
  const { positional, flags } = parseMailArgv(argv)
  const agent = positional[0] ?? flags.as
  const max = Number(flags.max ?? 540)
  if (!agent || !Number.isFinite(max) || max <= 0) throw new Error('usage: bion mail wait <agent> [--max <secs>]')
  return { agent, max }
}

export function formatPollResult(result: PollResult): string {
  const lines: string[] = []
  for (const c of result.consumed) {
    const msg = parse(c.content)
    lines.push(`[consumed] ${c.path}`)
    lines.push(`  intent=${msg.intent}`)
    // the summary lives only in the messages row, never in the packet file: without this line a summary-only answer read as empty
    if (c.message?.summary?.trim()) lines.push(`  summary: ${c.message.summary.trim()}`)
    if (c.task) lines.push(`  task: ${c.task.id} (${c.task.status})`)
    if (msg.refs.length) lines.push(`  refs=${msg.refs.join(',')}`)
    for (const [k, val] of Object.entries(msg.fields)) lines.push(`  field ${k}=${val}`)
    if (msg.note) lines.push(`  note: ${msg.note}`)
  }
  for (const t of result.requeued ?? []) {
    lines.push(`[requeued] task ${t.id} (${t.status}): ${t.title}`)
    lines.push('  your Desk stopped the round that held it. Follow the new mail first; go on with this task unless that mail says otherwise. Check git status for half-done work.')
  }
  for (const f of result.flagged) {
    lines.push(`[flagged] ${f.path} — ${f.reason} (content_sha256=${f.content_sha256})`)
  }
  return lines.length ? lines.join('\n') : '(no mail)'
}

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The title of the one conversation lines are typed into (scripts/chat-pin.ps1). */
const chatFile = (): string => resolve(stateDir(), 'chat-title.txt')

/** The command line that types `text`. It logs every attempt to .bion/state/live-notify.log unless `log` is false. */
function notifyArgs(text: string, attempts: number, log = true): string[] {
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', resolve(REPO_DIR, 'scripts', 'live-notify.ps1'), '-Text', text, '-Attempts', String(attempts), '-DraftState', resolve(stateDir(), 'chat-draft.json'), '-ChatFile', chatFile(), ...(log ? ['-Log', resolve(stateDir(), 'live-notify.log')] : [])]
}

/** One try without blocking the caller's event loop: the daemon's retry of held notices, which logs for itself. */
export function typeLine(text: string): Promise<{ ok: boolean; output: string }> {
  if (process.env.BION_LIVE_NOTIFY === 'off') return Promise.resolve({ ok: false, output: 'live-notify is off (BION_LIVE_NOTIFY=off)' })
  return new Promise((done) => {
    execFile('powershell', notifyArgs(text, 1, false), { encoding: 'utf8', timeout: 100_000, windowsHide: true }, (err, stdout, stderr) => done({ ok: !err, output: `${stdout}${stderr}`.trim() || String(err ?? '') }))
  })
}

/** Run scripts/live-notify.ps1 (types into the Claude Desktop prompt box and presses Send). Three tries: the daemon has the rest. */
export function runLiveNotify(text: string): { ok: boolean; output: string; text: string } {
  if (process.env.BION_LIVE_NOTIFY === 'off') return { ok: true, output: 'live-notify skipped (BION_LIVE_NOTIFY=off)', text }
  const r = spawnSync('powershell', notifyArgs(text, 3), {
    encoding: 'utf8',
    timeout: 180_000,
  })
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() || (r.error ? String(r.error) : '')
  return { ok: r.status === 0, output, text }
}

/**
 * Fire a live-notify line in the background (the daemon's FAULT line): never waits on the UI. Output, including
 * any LIVE-NOTIFY FAILED line, is appended to .bion/state/live-notify.log.
 */
export function liveNotifyTextDetached(line: string): void {
  if (!line || process.env.BION_LIVE_NOTIFY === 'off') return
  try {
    const dir = resolve(REPO_DIR, '.bion', 'state')
    mkdirSync(dir, { recursive: true })
    // PowerShell started detached (no console) never runs its script, and a plain child dies with its parent:
    // `cmd /c start` gives it a console of its own (hidden). The line goes through a file, so cmd never parses it.
    const textFile = resolve(dir, `live-notify-${process.pid}-${Date.now()}.txt`)
    writeFileSync(textFile, line, 'utf8')
    const child = spawn('cmd.exe', ['/d', '/c', 'start', '""', '/min', 'powershell', '-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-STA',
      '-File', resolve(REPO_DIR, 'scripts', 'live-notify.ps1'), '-TextFile', textFile, '-Log', resolve(dir, 'live-notify.log'), '-DraftState', resolve(dir, 'chat-draft.json'), '-ChatFile', chatFile()], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
  } catch {
    // never let a notify problem break the caller
  }
}

const undeliveredKey = (id: string): string => `notify:mail-undelivered:${id}`

/** The line the Desk chat gets for a mail, or null: by what the mail does (comms/policy.ts), never by who sends it. */
export function liveNotifyLine(args: SendArgs, id: string): string | null {
  if (!(DESKTOP_IDS as readonly string[]).includes(args.to)) return null
  if (!policyFor(args.intent).chat) return null
  const what = (args.note ?? args.summary ?? args.intent).replace(/[\r\n"]+/g, ' ').trim()
  return `[${args.fields['sent-by'] ?? args.from}] mail ${id.slice(0, 8)} (${args.intent}): ${what}`
}

/** The phone push when the typed notify failed. Every content mail gets one, a closing `done` too: until 24 Dec 2026 a round's `done`
 *  got none, so with the screen locked nobody was told of it at all. */
export function undeliveredPush(args: Pick<SendArgs, 'from' | 'to' | 'intent'> & { fields?: Record<string, string> }, id: string, env: NodeJS.ProcessEnv = process.env): { title: string; message: string; priority: number; tags: string[] } {
  const what = `Mail ${id.slice(0, 8)} (${args.intent}) from ${args.fields?.['sent-by'] ?? args.from} is in the ${args.to} box`
  if (env.BION_WAKE !== 'full') return { title: `Bion: ${args.to} was not told`, message: `${what}; the typed notify failed.`, priority: 4, tags: ['bion', 'warning'] }
  return { title: `Bion: ${args.from} sent a ${args.intent}`, message: `${what}, from a session the daemon launched.`, priority: 4, tags: ['bion'] }
}

/** The lane lock: only the session that holds an implementer's lane may take its mail or send as it. A free lane is taken; a
 *  person's own shell is never refused. `override` is Forces's word for one command. */
export function requireLane(agent: string, doing: string, override?: string, me: Caller | null = callerFromEnv(), root?: string): void {
  if (!me || !(IMPLEMENTER_IDS as readonly string[]).includes(agent)) return
  const r = claimLane(agent, me, { root })
  if (r.ok) return
  if (override && override !== 'true') {
    console.error(`lane override (${override}): ${tag(agent, r.holder)} still holds the lane`)
    return
  }
  throw new Error(
    `refused: ${tag(agent, r.holder)} holds ${agent}'s lane since ${r.holder.since}, so ${tag(agent, me)} may not ${doing}. ` +
      `Tell the user. Only on their word: --override "<their reason>" for this one command, or bion lane take ${agent}`,
  )
}

/** A send as the CLI makes it: the packet, then its live-notify, then the phone when that failed. */
export async function sendAndNotify(args: SendArgs): Promise<void> {
  const result = await sendMail(args, { typingMs: 4 * 60_000 })
  console.log(`message id: ${result.message.id}`)
  console.log(`path: ${result.path}`)
  if (result.task) console.log(`task: ${result.task.id} (${result.task.status})`)
  for (const t of result.closed ?? []) console.log(`task ${t.id} -> ${t.status}`)
  if (result.warning) console.log(`WARNING: ${result.warning}`)
  if (result.deduped) console.log('(deduped: identical packet already existed)')
  const id = result.message.id, line = result.line
  if (!line) {
    if (!result.deduped && process.env.BION_LIVE_NOTIFY === 'off' && liveNotifyLine(args, id)) console.log('live-notify skipped (BION_LIVE_NOTIFY=off): nobody was told, the backstop will say so')
    return
  }
  const n = runLiveNotify(line)
  console.log(n.output)
  if (n.ok) return delivered(id)
  patchHeld(id, { busyUntil: undefined })
  console.error(`LIVE-NOTIFY FAILED for mail ${id}: the mail is in Desktop's box but Desktop was NOT told yet. The phone push is queued and the daemon types the line as soon as it can. Do not send again.`)
  process.exitCode = 3
  // the second leg: ids only, never the note (the push leaves this machine)
  await pushForces(undeliveredPush(args, id), undeliveredKey(id))
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  const override = parseMailArgv(rest).flags.override
  if (cmd === 'send') {
    const args = parseSendArgs(rest), me = callerFromEnv()
    requireLane(args.from, `send as ${args.from}`, override, me)
    if ((IMPLEMENTER_IDS as readonly string[]).includes(args.from)) args.fields = { ...args.fields, 'sent-by': me ? tag(args.from, me) : args.from, ...(override ? { override } : {}) }
    await sendAndNotify(args)
  } else if (cmd === 'peek') {
    // rule D (Desk 11 Dec): read unread mail WITHOUT consuming it, so a daemon-wake session that cannot do the work leaves it for the interactive session
    const { as } = parsePollArgs(rest)
    const files = listBox(as, 'unread')
    if (!files.length) console.log('(no mail)')
    for (const f of files) {
      console.log(`[unread] ${f}`)
      for (const l of readFileSync(f, 'utf8').split(/\r?\n/)) if (l.trim()) console.log(`  ${l.replace(/^@/, '')}`)
    }
  } else if (cmd === 'defer') {
    // a woken session that cannot do the pending work says so: the daemon stops waking the agent for it until other mail arrives
    const { as } = parsePollArgs(rest)
    requireLane(as, 'defer its mail', override)
    const ids = listBox(as, 'unread').map((f) => basename(f, '.md'))
    const why = parseMailArgv(rest).flags.why ?? 'needs an interactive session'
    patchWakeRecord(as, { hold: { ids, task: null, at: new Date().toISOString(), by: 'session', why } })
    console.log(`deferred ${ids.length} packet(s) for ${as}: ${why}`)
  } else if (cmd === 'notify') {
    const { flags } = parseMailArgv(rest)
    if (!flags.text) throw new Error('usage: bion mail notify --text "<line>"')
    const n = runLiveNotify(flags.text)
    console.log(n.output)
    if (!n.ok) process.exitCode = 3
  } else if (cmd === 'poll') {
    requireLane(parsePollArgs(rest).as, 'poll its mail', override)
    const result = await pollMail(parsePollArgs(rest))
    console.log(formatPollResult(result))
  } else if (cmd === 'wait') {
    const w = parseWaitArgs(rest)
    requireLane(w.agent, 'wait for its mail', override)
    const r = await waitForMail(w.agent, w.max, { exec: pool() })
    console.log(r.timedOut ? `(no mail after ${w.max}s): run the wait again` : `mail: ${r.ids.join(' ')} — poll (bion mail poll --as ${w.agent}) and act now`)
  } else {
    throw new Error('usage: bion mail <send|poll|peek|defer|wait|notify> ...')
  }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
    .then(() => closePool())
    .then(() => process.exit()) // with process.exitCode: a plain exit(0) here hid every failed notify
    .catch((err) => {
      console.error('bion mail failed:', err.message)
      process.exit(1)
    })
}
