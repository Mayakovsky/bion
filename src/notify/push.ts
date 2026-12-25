import { env } from '../env.js'
import { markPushed, noticeLog } from './delivery.js'
import { describeNotify, notifyForces, type NotifyInput, type NotifyResult } from './ntfy.js'

// The second notify leg (Forces, 21 Dec 2026): a phone push that does not need the Claude window. Never the URL or token in a log
// (inv 9). A push never throws into its caller. A failed push stays in the outbox and the daemon retries it every tick. What became of
// it is logged by whoever really sent it (recordPush, called by the outbox drain): until 24 Dec 2026 a push queued by a session was
// sent by the daemon without a word, and one that ntfy refused was marked done.

export class PushRefused extends Error {
  constructor(readonly status: number | undefined) {
    super(`ntfy answered ${status}`)
    this.name = 'PushRefused'
  }
}

/** notifyForces that throws on every refusal, so nothing takes a refused push for a sent one. */
export async function sendOrThrow(input: NotifyInput): Promise<NotifyResult> {
  const r = await notifyForces(input)
  if (!r.sent && !r.dryRun) throw new PushRefused(r.status)
  return r
}

export function pushLogLine(input: NotifyInput, outcome: string): string {
  return `${describeNotify(input)} ${outcome}`
}

export function logPush(input: NotifyInput, outcome: string, root?: string): void {
  const line = pushLogLine(input, outcome)
  console.log(line)
  noticeLog(line, root)
}

const sentOutcome = (r: NotifyResult): string => (r.dryRun ? 'dry-run (BION_NTFY_URL not set)' : `sent${r.status ? ` (${r.status})` : ''}`)
/** The error's name and ntfy's status only: a message could carry the URL. */
const failOutcome = (err: unknown): string => (err instanceof PushRefused ? `refused by ntfy (${err.status})` : `failed (${(err as Error)?.name ?? 'Error'})`)

const lastFailure = new Map<string, string>()
/** What one send from the outbox came to. A failure that repeats every tick is logged once per reason. */
export function recordPush(dedupKey: string, input: NotifyInput, got: { result: NotifyResult } | { error: unknown }): void {
  if ('result' in got) {
    lastFailure.delete(dedupKey)
    logPush(input, sentOutcome(got.result))
    if (got.result.sent) markPushed(dedupKey, got.result.status)
    return
  }
  const why = failOutcome(got.error)
  if (lastFailure.get(dedupKey) === why) return
  lastFailure.set(dedupKey, why)
  logPush(input, `${why}, kept for retry`)
}

/** Push to Forces's phone. `durable: false` skips the database (used when the database is what failed). */
export async function pushForces(input: NotifyInput, dedupKey: string, opts: { durable?: boolean } = {}): Promise<void> {
  if (opts.durable === false) {
    try { logPush(input, sentOutcome(await sendOrThrow(input))) } catch (err) { logPush(input, failOutcome(err)) }
    return
  }
  try {
    const { enqueueOutbox, drainOutbox } = await import('../db/outbox.js')
    const { withTransaction } = await import('../db/pool.js')
    await withTransaction((client) => enqueueOutbox({ kind: 'notify', payload: input, dedupKey }, client))
    if (env.onSessionLogin) logPush(input, 'queued for the daemon')
    await drainOutbox().catch(() => {}) // the drain has logged what it could not send, and the row stays
  } catch (err) {
    logPush(input, `NOT queued (${(err as Error).name}): no database`)
  }
}
