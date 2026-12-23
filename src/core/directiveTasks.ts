import { pool, type Executor } from '../db/pool.js'
import type { Message, Task } from './types.js'

// Directives are tasks (coordination overhaul §3E / §7.4). A directive-class packet creates a task for
// its recipient (`queued`); consuming the packet claims it (`claimed`); the recipient's first
// `bion state working` after the claim starts it (`in_progress`, see agentState.ts); the recipient's
// `done`/`closed` report closes it and `blocked` parks it. `next` reports progress; the task stays open.

export const DIRECTIVE_INTENTS = new Set(['directive', 'go', 'build', 'fix', 'reshoot', 'shoot', 'repair'])
export const CLOSING_INTENTS: Record<string, Task['status']> = { done: 'done', closed: 'done', blocked: 'blocked' }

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

/** A stop put the round that held `id` to an end: the task waits in the queue again. False when it was not open. */
export async function requeueTask(agent: string, id: string, exec: Executor = pool()): Promise<boolean> {
  const res = await exec.query(`UPDATE tasks SET status = 'queued', updated = now() WHERE id = $1 AND owner = $2 AND status IN ('claimed','in_progress') RETURNING id`, [id, agent])
  return res.rows.length > 0
}

/** Claim requeued tasks again. Their mail was consumed long ago, so claimTaskForMessage never sees them. */
export async function reclaimTasks(agent: string, ids: string[], exec: Executor = pool()): Promise<DirectiveTask[]> {
  if (!ids.length) return []
  const res = await exec.query<DirectiveTask>(`UPDATE tasks SET status = 'claimed', updated = now() WHERE id = ANY($1) AND owner = $2 AND status = 'queued' RETURNING ${TASK_COLUMNS}`, [ids, agent])
  return res.rows
}

// A task reference as people write it: the task id (`msg-1a2b3c4d`), a message id, or the packet's file
// id (the uuid `bion mail poll` shows in the path), in full or as its first 8 hex digits.
const REF_ID_RE = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\b/gi

/** Tasks of `agent` (any status) that `ref` names: by task id, else by message id or packet file id. */
async function findTasksByRef(agent: string, ref: string, exec: Executor): Promise<{ id: string; status: Task['status'] }[]> {
  const exact = await exec.query<{ id: string; status: Task['status'] }>(
    `SELECT id, status FROM tasks WHERE id = $1 AND owner = $2`,
    [ref.trim(), agent],
  )
  if (exact.rows.length) return exact.rows
  const ids = ref.match(REF_ID_RE)?.map((x) => x.toLowerCase()) ?? []
  if (!ids.length) return []
  const res = await exec.query<{ id: string; status: Task['status'] }>(
    `SELECT t.id, t.status FROM tasks t JOIN messages m ON m.id::text = t.message_ref
     WHERE t.owner = $1 AND EXISTS (
       SELECT 1 FROM unnest($2::text[]) AS r(id)
       WHERE starts_with(lower(m.id::text), r.id)
          OR starts_with(lower(regexp_replace(m.body_path, '^.*[\\\\/]', '')), r.id))`,
    [agent, ids],
  )
  return res.rows
}

export interface CloseResult {
  /** The tasks closed or parked. */
  closed: DirectiveTask[]
  /** Set when the report named something but changed no task, so the miss is never silent. */
  warning?: string
}

/**
 * An outbound done/closed/blocked packet from `agent` closes or parks ONE task: an explicit `task`
 * reference, else the first ref (in order) that names an open task, else (only when the packet has no
 * refs) the agent's most recently touched open task. Other tasks the refs name stay open (Desk, 5 Dec:
 * a report that only cites a task must not close it). `next` is a progress report and changes nothing.
 */
export async function closeTasksForReport(
  agent: string,
  intent: string,
  opts: { task?: string; refs?: string[] } = {},
  exec: Executor = pool(),
): Promise<CloseResult> {
  const status = CLOSING_INTENTS[intent]
  if (!status) return { closed: [] }
  let ids: string[]
  if (opts.task) {
    const found = await findTasksByRef(agent, opts.task, exec)
    if (!found.length) return { closed: [], warning: `no task of ${agent} matches "${opts.task}"; nothing was closed` }
    ids = found.map((t) => t.id)
  } else {
    const open = await openTasksFor(agent, exec)
    if (!open.length) return { closed: [] }
    const refs = opts.refs ?? []
    if (refs.length) {
      const openIds = new Set(open.map((t) => t.id))
      ids = []
      for (const r of refs) {
        const hit = (await findTasksByRef(agent, r, exec)).find((t) => openIds.has(t.id))
        if (hit) { ids = [hit.id]; break }
      }
      if (!ids.length) {
        return {
          closed: [],
          warning: `refs name no open task of ${agent}; nothing was closed (open: ${open.map((t) => t.id).join(', ')}; use --field task=<id>)`,
        }
      }
    } else {
      ids = [open[0]!.id]
    }
  }
  const res = await exec.query<DirectiveTask>(
    `UPDATE tasks SET status = $2, updated = now()
     WHERE id = ANY($1) AND owner = $3 AND status IN ('queued','claimed','in_progress','blocked')
     RETURNING ${TASK_COLUMNS}`,
    [ids, status, agent],
  )
  if (!res.rows.length) return { closed: [], warning: `${ids.join(', ')} was already closed; nothing changed` }
  return { closed: res.rows }
}
