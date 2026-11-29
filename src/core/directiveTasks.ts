import { pool, type Executor } from '../db/pool.js'
import type { Message, Task } from './types.js'

// Directives are tasks (coordination overhaul §3E / §7.4). A directive-class packet creates a task for
// its recipient (`queued`); consuming the packet claims it (`claimed`); the recipient's first
// `bion state working` after the claim starts it (`in_progress`, see agentState.ts); the recipient's
// report packet closes it (`done`) or parks it (`blocked`).

export const DIRECTIVE_INTENTS = new Set(['directive', 'go', 'build', 'fix', 'reshoot', 'shoot', 'repair'])
export const CLOSING_INTENTS: Record<string, Task['status']> = { done: 'done', next: 'done', blocked: 'blocked' }

const TASK_COLUMNS =
  'id, title, description, owner, priority, status, dependencies, ratified, project, branch, created, updated, message_ref'

export type DirectiveTask = Task & { message_ref: string | null }

export function directiveTaskId(messageId: string): string {
  return `msg-${messageId.slice(0, 8)}`
}

/** Create the `queued` task for a directive-class packet. Idempotent per message (same id). */
export async function createDirectiveTask(
  message: Pick<Message, 'id' | 'recipient' | 'project'>,
  intent: string,
  note: string | undefined,
  exec: Executor = pool(),
): Promise<DirectiveTask> {
  const title = `${intent}: ${(note ?? '').trim() || '(no note)'}`.slice(0, 200)
  const res = await exec.query<DirectiveTask>(
    `INSERT INTO tasks (id, title, description, owner, status, project, message_ref)
     VALUES ($1, $2, $3, $4, 'queued', $5, $6)
     ON CONFLICT (id) DO NOTHING
     RETURNING ${TASK_COLUMNS}`,
    [directiveTaskId(message.id), title, note ?? '', message.recipient, message.project ?? null, message.id],
  )
  if (res.rows[0]) return res.rows[0]
  const existing = await exec.query<DirectiveTask>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = $1`, [
    directiveTaskId(message.id),
  ])
  return existing.rows[0]!
}

/** Consumption claims the task a message created (queued -> claimed). Null when it created none. */
export async function claimTaskForMessage(messageId: string, exec: Executor = pool()): Promise<DirectiveTask | null> {
  const res = await exec.query<DirectiveTask>(
    `UPDATE tasks SET status = 'claimed', updated = now()
     WHERE message_ref = $1 AND status = 'queued'
     RETURNING ${TASK_COLUMNS}`,
    [messageId],
  )
  return res.rows[0] ?? null
}

/** Open (claimed / in_progress) tasks owned by `agent`, newest first. */
export async function openTasksFor(agent: string, exec: Executor = pool()): Promise<DirectiveTask[]> {
  const res = await exec.query<DirectiveTask>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE owner = $1 AND status IN ('claimed','in_progress') ORDER BY updated DESC`,
    [agent],
  )
  return res.rows
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * An outbound done/next/blocked packet from `agent` closes or blocks its task. Which task: an explicit
 * `task` id, else every open task of the agent whose message id appears in the packet's refs, else the
 * agent's most recently touched open task. Returns the tasks changed.
 */
export async function closeTasksForReport(
  agent: string,
  intent: string,
  opts: { task?: string; refs?: string[] } = {},
  exec: Executor = pool(),
): Promise<DirectiveTask[]> {
  const status = CLOSING_INTENTS[intent]
  if (!status) return []
  let ids: string[]
  if (opts.task) {
    ids = [opts.task]
  } else {
    const open = await openTasksFor(agent, exec)
    if (!open.length) return []
    const refIds = new Set((opts.refs ?? []).flatMap((r) => r.match(UUID_RE) ?? []).map((s) => s.toLowerCase()))
    const byRef = open.filter((t) => t.message_ref && refIds.has(t.message_ref.toLowerCase()))
    ids = (byRef.length ? byRef : [open[0]!]).map((t) => t.id)
  }
  const res = await exec.query<DirectiveTask>(
    `UPDATE tasks SET status = $2, updated = now()
     WHERE id = ANY($1) AND owner = $3 AND status IN ('queued','claimed','in_progress','blocked')
     RETURNING ${TASK_COLUMNS}`,
    [ids, status, agent],
  )
  return res.rows
}
