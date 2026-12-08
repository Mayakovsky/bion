import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { closePool } from '../db/pool.js'
import { pointer, serialize, parse, validate } from '../comms/protocol.js'
import { KovAdapter } from '../adapters/kov.js'
import { DesktopAdapter } from '../adapters/desktop.js'
import { isValidProjectName, RESERVED_BOX_NAMES } from '../mailbox/mailbox.js'
import type { AgentAdapter, DispatchResult, PollResult } from '../adapters/types.js'
import { claimTaskForMessage, closeTasksForReport, createDirectiveTask, DIRECTIVE_INTENTS, CLOSING_INTENTS } from '../core/directiveTasks.js'
import { clearSleepFlag, patchState, readState, setSleepFlag, unreadCount } from '../core/agentState.js'
import { waitForMail } from '../core/gate.js'
import { pool } from '../db/pool.js'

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
  'usage: bion mail send --from <kov|kov2|desktop|desktop2> --to <kov|kov2|desktop|desktop2> --intent <opcode> ' +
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
  if (!flags.as) throw new Error('usage: bion mail poll --as <kov|kov2|desktop|desktop2>')
  return { as: flags.as }
}

/** Implementer instances: `kov`, plus `kov2` (Desktop's FX Lab partner, migration 0014). */
export const IMPLEMENTER_IDS = ['kov', 'kov2'] as const
/** Desktop identities: `desktop` (the final10 loop), plus `desktop2` (the FX Lab conversation, migration 0015). */
export const DESKTOP_IDS = ['desktop', 'desktop2'] as const

function adapterFor(id: string, mailRoot?: string): AgentAdapter {
  if ((IMPLEMENTER_IDS as readonly string[]).includes(id)) return new KovAdapter({ mailRoot, id })
  if ((DESKTOP_IDS as readonly string[]).includes(id)) return new DesktopAdapter({ mailRoot, id })
  throw new Error(`unknown agent id "${id}" — expected one of ${[...IMPLEMENTER_IDS, ...DESKTOP_IDS].join(', ')}`)
}

/**
 * Build the envelope via pointer()/serialize(), validate() it (hard stop on failure — no dispatch,
 * so no file written and no DB row created), then dispatch on the RECIPIENT's adapter (dispatch()
 * throws if packet.recipient !== that adapter's id, so --to must resolve the right instance).
 */
export async function sendMail(args: SendArgs, opts: { mailRoot?: string } = {}): Promise<DispatchResult> {
  const msg = pointer(args.intent, { refs: args.refs, fields: args.fields, note: args.note })
  const v = validate(msg)
  if (!v.ok) throw new Error(`mail send: validation failed — ${v.errors.join('; ')}`)

  const body = serialize(msg)
  const recipient = adapterFor(args.to, opts.mailRoot)
  const result = await recipient.dispatch({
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

  // Comms hardening H1: a `sleep` packet from a Desktop identity lets the implementer stop (gate) and keeps the daemon from waking it;
  // any other packet to it ends the sleep.
  if ((IMPLEMENTER_IDS as readonly string[]).includes(args.to)) {
    if (args.intent === 'sleep' && (DESKTOP_IDS as readonly string[]).includes(args.from)) setSleepFlag(args.to, `sleep from ${args.from}: ${args.note ?? ''}`.trim())
    else clearSleepFlag(args.to)
  }

  // Directives are tasks (§7.4): a directive-class packet queues one for its recipient; a done/closed/
  // blocked report from the sender closes or blocks the sender's own task.
  if (DIRECTIVE_INTENTS.has(args.intent)) {
    result.task = await createDirectiveTask(result.message, args.intent, args.note)
  }
  if (CLOSING_INTENTS[args.intent]) {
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
    if (c.task) lines.push(`  task: ${c.task.id} (${c.task.status})`)
    if (msg.refs.length) lines.push(`  refs=${msg.refs.join(',')}`)
    for (const [k, val] of Object.entries(msg.fields)) lines.push(`  field ${k}=${val}`)
    if (msg.note) lines.push(`  note: ${msg.note}`)
  }
  for (const f of result.flagged) {
    lines.push(`[flagged] ${f.path} — ${f.reason} (content_sha256=${f.content_sha256})`)
  }
  return lines.length ? lines.join('\n') : '(no mail)'
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'send') {
    const result = await sendMail(parseSendArgs(rest))
    console.log(`message id: ${result.message.id}`)
    console.log(`path: ${result.path}`)
    if (result.task) console.log(`task: ${result.task.id} (${result.task.status})`)
    for (const t of result.closed ?? []) console.log(`task ${t.id} -> ${t.status}`)
    if (result.warning) console.log(`WARNING: ${result.warning}`)
    if (result.deduped) console.log('(deduped: identical packet already existed)')
  } else if (cmd === 'poll') {
    const result = await pollMail(parsePollArgs(rest))
    console.log(formatPollResult(result))
  } else if (cmd === 'wait') {
    const w = parseWaitArgs(rest)
    const r = await waitForMail(w.agent, w.max, { exec: pool() })
    console.log(r.timedOut ? `(no mail after ${w.max}s): run the wait again` : `mail: ${r.ids.join(' ')} — poll (bion mail poll --as ${w.agent}) and act now`)
  } else {
    throw new Error('usage: bion mail <send|poll|wait> ...')
  }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
    .then(() => closePool())
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('bion mail failed:', err.message)
      process.exit(1)
    })
}
