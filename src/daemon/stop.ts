import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { parse } from '../comms/protocol.js'
import { readState, setState } from '../core/agentState.js'
import { consume } from '../core/consumption.js'
import { openTasksFor, requeueTask } from '../core/directiveTasks.js'
import { recordEvent } from '../core/events.js'
import { deskFor } from '../core/hookPackets.js'
import { laneHolder, releaseRound, tag } from '../core/lane.js'
import { liveWakeRun, patchWakeRecord, pidAlive, readWakeRecord, type RoundCut, type WakeRun } from '../core/wakeRecord.js'
import type { Executor } from '../db/pool.js'
import { listBox, movePacket } from '../mailbox/mailbox.js'
import { FULL_WAKE_AGENTS, type WakeChild, type WakeState } from './wake.js'

// The enforced stop (Desktop, R14 Part C, 22 Dec 2026): until now a Desk could start a round at any time and stop none, because a
// round reads its mail only when it chooses to. A `stop` packet from an agent's own Desk is carried out by the daemon:
//   1. the round's whole process tree is ended (its claude, and every shell, build and script under it);
//   2. the round is recorded as cut, with the task it held (event agent.round.cut);
//   3. that task goes back to `queued`; the agent's next poll takes it up again (cli/mail.ts: pollMail);
//   4. the daemon starts no round for the agent until mail comes that was not there at the stop;
//   5. the Desk gets a mail that says what was cut.
// The packet is found in the database, so it works even when the round has already polled it. It never touches a round that
// started after it was sent, nor a window: those are not the daemon's children.

const run = promisify(execFile)

export interface Proc { pid: number; ppid: number; born: string; cmd: string }
/** Every process on the machine, with what is needed to tell a tree and to notice a reused pid. */
export async function processes(): Promise<Proc[]> {
  if (process.platform !== 'win32') {
    const { stdout } = await run('ps', ['-eo', 'pid=,ppid=,lstart=,args='], { maxBuffer: 1 << 26 })
    return stdout.split('\n').flatMap((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(l); return m ? [{ pid: +m[1]!, ppid: +m[2]!, born: m[3]!, cmd: m[4]! }] : [] })
  }
  const ps = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; born=$(if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{''}); cmd="$($_.CommandLine)" } })`
  const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 30_000, maxBuffer: 1 << 26 })
  return JSON.parse(stdout) as Proc[]
}

/** `root` and everything started under it, parents first. A process born before its "parent" only has a reused parent pid. */
export function tree(all: Proc[], root: number): Proc[] {
  const top = all.find((p) => p.pid === root)
  if (!top) return []
  const out = [top]
  for (let i = 0; i < out.length; i++) for (const p of all) if (p.ppid === out[i]!.pid && !out.includes(p) && (process.platform !== 'win32' || p.born >= out[i]!.born)) out.push(p)
  return out
}

async function kill(pid: number, whole: boolean): Promise<void> {
  if (process.platform === 'win32') await run('taskkill', ['/PID', String(pid), ...(whole ? ['/T'] : []), '/F'], { windowsHide: true, timeout: 15_000 }).catch(() => {})
  else try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
}

export type KillResult = { ok: true; ended: number } | { ok: false; why: string } | { ok: 'not-ours' }

/** End the round's tree. Without the child's own handle (the daemon restarted since) the pid must still carry the round's session id. */
export async function killRound(r: WakeRun, owned: boolean, list: () => Promise<Proc[]> = processes): Promise<KillResult> {
  let mine: Proc[] = []
  try { mine = tree(await list(), r.pid) } catch (err) {
    // no process list: a round this daemon started can still be ended by its pid
    if (!owned) return { ok: false, why: `the process list could not be read (${(err as { code?: string }).code ?? (err as Error).name})` }
  }
  if (!owned && !(r.sessionId && mine[0]?.cmd.includes(r.sessionId))) return { ok: 'not-ours' }
  await kill(r.pid, true)
  let left: Proc[] = []
  for (let i = 0; i < 4; i++) {
    // a child whose parent died first is out of taskkill's reach, but not out of the list made before
    const now = await list().catch(() => null)
    left = now ? now.filter((p) => mine.some((m) => m.pid === p.pid && m.born === p.born)) : mine.filter((m) => pidAlive(m.pid))
    // whatever the round started in the moment between the list and the kill
    if (now) for (const m of mine) for (const p of now) if (p.ppid === m.pid && p.born >= m.born && m.born && !left.includes(p) && !now.some((x) => x.pid === m.pid && x.born !== m.born)) left.push(p)
    if (!left.length && !pidAlive(r.pid)) return { ok: true, ended: mine.length }
    for (const p of left) await kill(p.pid, true)
    await new Promise((res) => setTimeout(res, 250))
  }
  return left.length || pidAlive(r.pid) ? { ok: false, why: `still running after 4 tries: pid ${[...new Set([...(pidAlive(r.pid) ? [r.pid] : []), ...left.map((p) => p.pid)])].join(', ')}` } : { ok: true, ended: mine.length }
}

export interface StopDeps {
  exec: Executor
  send: (agent: string, intent: string, note: string, fields: Record<string, string>) => Promise<void>
  agents?: string[]
  stateRoot?: string
  mailRoot?: string
  /** Tests replace it. */
  killRound?: (r: WakeRun, owned: boolean) => Promise<KillResult>
}
export interface Stopped { agent: string; mail: string; result: 'stopped' | 'nothing running' | 'not stopped' | 'refused' }

interface StopMail { id: string; sender: string; recipient: string; ts: Date; body_path: string | null; body: string }
const doneKey = (id: string): string => `agent.stop:${id}`

/** Stop packets nothing has been done about yet. A day old is dropped: whatever it meant to stop is long over. */
async function pending(agents: string[], exec: Executor): Promise<StopMail[]> {
  const { rows } = await exec.query<StopMail>(
    `SELECT m.id, m.sender, m.recipient, m.ts, m.body_path, o.payload->>'body' AS body
     FROM messages m JOIN outbox o ON o.kind = 'publish' AND o.payload->>'messageId' = m.id::text
     WHERE m.type = 'stop' AND m.recipient = ANY($1) AND m.ts > now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.dedup_key = 'agent.stop:' || m.id::text)
     ORDER BY m.ts`, [agents])
  return rows.filter((r) => parse(r.body).intent === 'stop')
}

/** One look for stop packets; the daemon looks every 2 seconds. */
export async function stopTick(ws: WakeState, d: StopDeps): Promise<Stopped[]> {
  const out: Stopped[] = []
  for (const m of await pending(d.agents ?? Object.keys(FULL_WAKE_AGENTS), d.exec)) {
    const agent = m.recipient
    if (ws.launching[agent]) continue // a round is being started this moment: looked at again in 2 seconds, when it can be seen
    ws.stopping[agent] = true
    try { out.push({ agent, mail: m.id, result: await stopOne(ws, m, d) }) } finally { delete ws.stopping[agent] }
  }
  return out
}

async function stopOne(ws: WakeState, m: StopMail, d: StopDeps): Promise<Stopped['result']> {
  const agent = m.recipient, root = d.stateRoot
  const finish = async (result: Stopped['result'], intent: string, note: string, fields: Record<string, string>) => {
    await d.send(agent, intent, note, { result, 'stop-mail': m.id.slice(0, 8), ...fields })
    await recordEvent({ kind: 'agent.stop', source: 'daemon:stop', payload: { agent, mail: m.id, by: m.sender, result, ...fields }, dedupKey: doneKey(m.id) }, d.exec)
    return result
  }
  if (m.sender !== deskFor(agent)) return finish('refused', 'status', 'Stop refused: only an agent\'s own Desk may stop it.', { from: m.sender })

  // kept in the wake record until the report is out, so a stop interrupted halfway is finished, not told as "nothing was running"
  const saved = readWakeRecord(agent, root).cut
  let cut: RoundCut | null = saved?.mail === m.id ? saved : null
  if (!cut) {
    const live = liveWakeRun(agent, root)
    const child: WakeChild | undefined = ws.running[agent]
    if (live && new Date(live.startedAt) <= m.ts) {
      const open = await openTasksFor(agent, d.exec)
      const held = [readState(agent, root)?.current_task?.id, live.task].find((id) => id && open.some((t) => t.id === id)) ?? open[0]?.id ?? null
      const k = await (d.killRound ?? killRound)(live, !!child && child.pid === live.pid)
      if (k.ok === false) return finish('not stopped', 'blocked', `${agent}'s round could not be stopped. See reason.`, { reason: k.why, task: held ?? 'none' })
      if (k.ok === true) {
        cut = { mail: m.id, at: new Date().toISOString(), task: held, session: live.sessionId, log: live.log, startedAt: live.startedAt, ended: k.ended }
        patchWakeRecord(agent, { cut, run: undefined, fail: undefined }, root)
      }
    }
  }
  // the packet is dealt with: a next round must not find it
  await consume(m.id, agent, d.exec)
  for (const p of listBox(agent, 'unread', d.mailRoot)) if (m.body_path && basename(p) === m.body_path.split(/[\\/]/).pop()) movePacket(agent, p, 'read', d.mailRoot)
  const ids = listBox(agent, 'unread', d.mailRoot).map((p) => basename(p, '.md')).sort()

  const later = liveWakeRun(agent, root)
  if (!cut) {
    const window = laneHolder(agent, root)
    if (!later) patchWakeRecord(agent, { hold: { ids, task: null, at: new Date().toISOString(), by: 'desk', why: `stopped by ${m.sender}` } }, root)
    return finish('nothing running', 'report', `No round of ${agent} was running. Nothing was stopped.`, {
      ...(later ? { 'newer-round': `started ${later.startedAt}, after this stop was sent; left alone` } : { rounds: `none will start until new mail comes to ${agent}` }),
      ...(window?.kind === 'window' ? { window: `${tag(agent, window)} is at work; a window is out of the daemon's reach` } : {}),
    })
  }
  const requeued = cut.task ? await requeueTask(agent, cut.task, d.exec) : false
  if (cut.task && requeued) patchWakeRecord(agent, { requeued: [...new Set([...(readWakeRecord(agent, root).requeued ?? []), cut.task])] }, root)
  patchWakeRecord(agent, { hold: { ids, task: null, at: new Date().toISOString(), by: 'desk', why: `stopped by ${m.sender}` } }, root)
  releaseRound(agent, root)
  const st = readState(agent, root)
  if (st && (!cut.session || !st.session_id || st.session_id === cut.session)) {
    await setState(agent, 'down', { why: `round stopped by ${m.sender}`, stateRoot: root, mailRoot: d.mailRoot, exec: d.exec })
  }
  if (cut.log) try { appendFileSync(cut.log, JSON.stringify({ type: 'bion', cut: `stopped by ${m.sender}`, at: cut.at, task: cut.task }) + '\n') } catch { /* the event below says it too */ }
  await recordEvent({ kind: 'agent.round.cut', source: 'daemon:stop', payload: { agent, by: m.sender, mail: m.id, task: cut.task, requeued, session: cut.session, startedAt: cut.startedAt, processes: cut.ended }, dedupKey: `agent.round.cut:${m.id}` }, d.exec)
  const others = (await openTasksFor(agent, d.exec)).map((t) => t.id)
  const r = await finish('stopped', 'report', `${agent}'s round was stopped on your mail.`, {
    task: cut.task ?? 'none', requeued: requeued ? 'yes' : 'no', 'round-started': cut.startedAt, 'stopped-at': cut.at, processes: String(cut.ended),
    ...(others.length ? { 'other-open-tasks': others.slice(0, 10).join(' ') } : {}),
    ...(cut.log ? { transcript: basename(cut.log) } : {}),
    next: `no round starts until new mail comes to ${agent}; work in its repos may be uncommitted`,
  })
  patchWakeRecord(agent, { cut: undefined }, root)
  return r
}
