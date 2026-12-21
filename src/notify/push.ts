import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { env } from '../env.js'
import { stateDir } from '../core/agentState.js'
import { describeNotify, notifyForces, type NotifyInput, type NotifyResult } from './ntfy.js'

// The second notify leg (Forces, 21 Dec 2026): a phone push that does not need the Claude window. One log line per push,
// sent or dry-run, never the URL or token (inv 9). A push never throws into its caller. A failed push stays in the outbox
// and the daemon retries it every tick.

/** notifyForces that throws when a retry could help, so the outbox keeps the row. A 4xx (bad topic or token) is final: retrying cannot fix it. */
export async function sendOrThrow(input: NotifyInput): Promise<NotifyResult> {
  const r = await notifyForces(input)
  if (!r.sent && !r.dryRun && (r.status === 429 || (r.status ?? 0) >= 500)) throw new Error(`ntfy answered ${r.status}`)
  return r
}

export function pushLogLine(input: NotifyInput, outcome: string): string {
  return `${describeNotify(input)} ${outcome}`
}

export function logPush(input: NotifyInput, outcome: string, root?: string): void {
  const line = pushLogLine(input, outcome)
  console.log(line)
  try {
    mkdirSync(stateDir(root), { recursive: true })
    appendFileSync(join(stateDir(root), 'live-notify.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* logging never breaks a push */
  }
}

/** Push to Forces's phone. `durable: false` skips the database (used when the database is what failed). */
export async function pushForces(input: NotifyInput, dedupKey: string, opts: { durable?: boolean } = {}): Promise<void> {
  let outcome: string
  try {
    let r: NotifyResult | undefined
    if (env.onSessionLogin && opts.durable !== false) await (await import('../db/outbox.js')).notifyDurably(input, dedupKey)
    else if (!env.ntfyUrl || opts.durable === false) r = await sendOrThrow(input)
    else r = await (await import('../db/outbox.js')).notifyDurably(input, dedupKey, { notify: sendOrThrow })
    outcome = !r ? 'queued for the daemon' : r.dryRun ? 'dry-run (BION_NTFY_URL not set)' : r.sent ? `sent${r.status ? ` (${r.status})` : ''}` : `refused by ntfy (${r.status})`
  } catch (err) {
    outcome = `failed (${(err as Error).name})${opts.durable === false ? '' : ', kept for retry'}` // the name only: a message could carry the URL
  }
  logPush(input, outcome)
}
