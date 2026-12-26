import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse } from '../comms/protocol.js'
import { stateDir } from '../core/agentState.js'
import { DIRECTIVE_INTENTS } from '../core/directiveTasks.js'
import { recordEvent } from '../core/events.js'
import { deskFor } from '../core/hookPackets.js'
import type { Executor } from '../db/pool.js'
import { repoRoot } from '../paths.js'

// A daemon restart on Desktop's word alone (Forces, 21 Dec 2026: "daemon restarts no longer need my approval when Desktop has authorized
// them"). Restarts only: a push or a gh command needs Forces's tap (`bion lane ask`), and so does a restart no mail grants.
//
//   1. Desktop's directive or answer carries `restart-grant=yes`. One mail is good for one restart.
//   2. The round runs `bion lane restart <agent> --grant <mail id>`: that only writes the request, .bion/state/restart.json.
//   3. The daemon starts no new round, lets the running ones end, checks the grant again and runs the BionRestart task (registered by
//      install-daemon.ps1). The task is outside the daemon's process tree, so stopping the daemon does not stop the restart.
//   4. The new daemon mails the desk what is running now. If the old one is still here after 5 minutes, it mails that instead.

export interface RestartRequest {
  agent: string
  /** Message id of the mail that grants it. */
  grant: string
  by: string
  at: string
  launchedAt?: string
}

const file = (root?: string): string => join(stateDir(root), 'restart.json')
export function readRestart(root?: string): RestartRequest | null {
  try { return JSON.parse(readFileSync(file(root), 'utf8')) as RestartRequest } catch { return null }
}
function write(r: RestartRequest, root?: string): void {
  mkdirSync(stateDir(root), { recursive: true })
  writeFileSync(file(root), JSON.stringify(r, null, 2) + '\n', 'utf8')
}
const usedKey = (messageId: string): string => `daemon.restart:${messageId}`

/** The mail `ref` names (message id, or the file id a poll shows; 8 characters are enough), if it grants `agent` a restart. Throws why not.
 *  The text is the database's own copy: the file in the mailbox can be edited. */
export async function checkGrant(agent: string, ref: string, exec: Executor): Promise<string> {
  if (!/^[0-9a-f]{8}[0-9a-f-]*$/i.test(ref)) throw new Error(`"${ref}" is not a mail id`)
  const { rows } = await exec.query<{ id: string; sender: string; body: string }>(
    `SELECT m.id, m.sender, o.payload->>'body' AS body FROM messages m
     JOIN outbox o ON o.kind = 'publish' AND o.payload->>'messageId' = m.id
     WHERE m.recipient = $1 AND (starts_with(m.id, $2) OR starts_with(regexp_replace(m.body_path, '^.*[\\\\/]', ''), $2))`,
    [agent, ref.toLowerCase()],
  )
  if (rows.length !== 1) throw new Error(rows.length ? `"${ref}" names ${rows.length} mails; give the full id` : `${agent} has no mail ${ref}`)
  const { id, sender, body } = rows[0]!, msg = parse(body)
  if (sender !== deskFor(agent)) throw new Error(`mail ${ref} is from ${sender}; only ${deskFor(agent)} can grant ${agent} a restart`)
  if (msg.intent !== 'answer' && !DIRECTIVE_INTENTS.has(msg.intent)) throw new Error(`mail ${ref} is a ${msg.intent}; a grant comes in a directive or an answer`)
  if (msg.fields['restart-grant']?.toLowerCase() !== 'yes') throw new Error(`mail ${ref} has no field restart-grant=yes; ask Forces instead: bion lane ask ${agent} --action restart-daemon`)
  if ((await exec.query(`SELECT 1 FROM events WHERE dedup_key = $1`, [usedKey(id)])).rows.length) throw new Error(`mail ${ref} was already used for a restart`)
  return id
}

export async function requestRestart(agent: string, ref: string, by: string, exec: Executor, root?: string): Promise<RestartRequest> {
  const waiting = readRestart(root)
  if (waiting) throw new Error(`a restart is already waiting (asked by ${waiting.by} at ${waiting.at})`)
  const r: RestartRequest = { agent, grant: await checkGrant(agent, ref, exec), by, at: new Date().toISOString() }
  write(r, root)
  return r
}

/** Restarts Forces tapped YES for, in this process's memory: a restart.json written by hand names none of them. */
const tapped = new Set<string>()
/** The approvals loop's way in, after a YES on the phone. */
export function restartOnTap(agent: string, askId: string, by: string, root?: string): void {
  const waiting = readRestart(root)
  if (waiting) throw new Error(`a restart is already waiting (asked by ${waiting.by} at ${waiting.at})`)
  const grant = `phone:${askId}`
  tapped.add(grant)
  write({ agent, grant, by, at: new Date().toISOString() }, root)
}

export interface RestartDeps {
  exec: Executor
  /** When this daemon started. */
  startedAt: string
  /** Agents with a round running now. */
  running: () => string[]
  send: (agent: string, intent: string, note: string, fields: Record<string, string>) => Promise<void>
  /** Starts the restart outside this process tree; tests replace it. */
  launch?: () => Promise<void>
  root?: string
  now?: number
}

const run = promisify(execFile)
async function launchTask(): Promise<void> {
  await run('schtasks', ['/run', '/tn', 'BionRestart'], { windowsHide: true, timeout: 30_000 })
}
function commit(): string {
  try { return execFileSync('git', ['-C', repoRoot(), 'log', '-1', '--format=%h %s'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim() } catch { return 'unknown' }
}

/** One look at the request. True while a restart is waiting or under way: the daemon then starts no new round. */
export async function restartTick(d: RestartDeps): Promise<boolean> {
  const r = readRestart(d.root)
  if (!r) return existsSync(file(d.root)) && (rmSync(file(d.root), { force: true }), false) // unreadable: dropped
  const now = d.now ?? Date.now()
  const end = async (intent: string, note: string, fields: Record<string, string>): Promise<boolean> => {
    await d.send(r.agent, intent, note, { ...fields, grant: r.grant, 'asked-by': r.by }) // before the file goes: a failed send is tried again
    rmSync(file(d.root), { force: true })
    return false
  }
  if (r.launchedAt) {
    if (d.startedAt > r.launchedAt) return end('report', r.grant.startsWith('phone:') ? "Daemon restarted on Forces's tap. See commit." : 'Daemon restarted on your grant. See commit.', { result: 'restarted', commit: commit(), pid: String(process.pid), started: d.startedAt })
    if (now - new Date(r.launchedAt).getTime() < 5 * 60_000) return true
    return end('blocked', 'The granted daemon restart did not happen; the old daemon still runs.', { result: 'not restarted', log: '.bion/daemon/restart.log' })
  }
  try { if (!tapped.has(r.grant)) await checkGrant(r.agent, r.grant, d.exec) } catch (err) {
    return end('blocked', 'Daemon restart refused. See reason.', { result: 'refused', reason: (err as Error).message })
  }
  const busy = d.running()
  if (busy.length) return true
  // used up before the launch: a crash in between costs a grant, never a second restart
  await recordEvent({ kind: 'daemon.restart', source: 'daemon', payload: { agent: r.agent, grant: r.grant, by: r.by }, dedupKey: usedKey(r.grant) }, d.exec)
  write({ ...r, launchedAt: new Date(now).toISOString() }, d.root)
  try { await (d.launch ?? launchTask)() } catch (err) {
    return end('blocked', 'The granted daemon restart could not be started.', { result: 'not restarted', reason: `task BionRestart: ${(err as { code?: string }).code ?? (err as Error).name}` })
  }
  return true
}
