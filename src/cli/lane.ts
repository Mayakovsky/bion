import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { setState } from '../core/agentState.js'
import { recordEvent } from '../core/events.js'
import { deskFor } from '../core/hookPackets.js'
import { addAsk, setPhone, callerFromEnv, claimLane, closeAsk, laneHolder, latestStep, openAsk, openAsks, readAsks, releaseLane, tag, type Caller } from '../core/lane.js'
import { liveWakeRun, patchWakeRecord, pidAlive } from '../core/wakeRecord.js'
import { closePool, pool, type Executor } from '../db/pool.js'
import { requestRestart } from '../daemon/restart.js'
import { drainOutbox, enqueueOutbox } from '../db/outbox.js'
import { guardedPush } from '../core/guardedPush.js'
import { repoPath } from '../paths.js'
import { IMPLEMENTER_IDS, requireLane, parseMailArgv, sendAndNotify, type SendArgs } from './mail.js'

// `bion lane`: who holds an agent's lane, and the two ways across it (ruling ef03b037, 21 Dec 2026).
//   status [agent]                                   the holder, its latest step, open requests
//   take <agent>                                     stop the daemon's round and give the lane to this window (Forces's word)
//   release <agent>                                  end a takeover
//   ask <agent> --action "<command>" --why "<text>" [--in <folder>]   a round asks Forces, on his phone, for one push, gh command or restart-daemon
//   phone <agent> <ask id>                           send an open request to Forces's phone again; a new one goes by itself
//   restart <agent> --grant <mail id>                a daemon restart the desk granted (field restart-grant=yes): the daemon does it when no round runs
//   push <agent> --directive <id> [--check]           the guarded push of Bion's main, for an agent with standing authority (core/guardedPush.ts)
//   withdraw <agent> <ask id> --result "<why>"       a round takes back an open request of its own agent; it can never approve one
//   done|refuse <agent> <ask id> --result "<text>"   Forces answers in a window he opened himself; the desk is mailed

const USAGE = `usage: bion lane status [agent] | take <agent> | release <agent> | ask <agent> --action "<git push ...|gh ...|restart-daemon>" --why "<text>" [--in <folder>] | phone <agent> <ask id> | restart <agent> --grant <mail id> | push <agent> --directive <id> [--check] | withdraw <agent> <ask id> --result "<why>" | done <agent> <ask id> --result "<text>" | refuse <agent> <ask id> --result "<text>"`

export interface LaneDeps {
  root?: string
  exec?: Executor
  /** Ends the process tree of a round; tests replace it. */
  kill?: (pid: number) => void
  alive?: (pid: number) => boolean
  mail?: (args: SendArgs) => Promise<void>
}

/** A pid can be reused: stop it only when it is a Claude Code process. */
function killRound(pid: number): void {
  if (process.platform !== 'win32') { process.kill(pid); return }
  const row = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
  if (!/^"(claude|node)[^"]*"/im.test(row)) throw new Error(`pid ${pid} is not a Claude Code process; nothing was stopped`)
  execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
}

export async function takeLane(agent: string, me: Caller | null, deps: LaneDeps = {}): Promise<string[]> {
  if (!me) throw new Error(`run this inside the window that is to take over (in Claude Code: ! bion lane take ${agent}); a plain shell has no session to give the lane to`)
  if (me.kind !== 'window') throw new Error('only a window a person sits at can take a lane')
  const { root, exec } = deps, alive = deps.alive ?? pidAlive
  const before = laneHolder(agent, root, Date.now(), alive), out: string[] = []
  const run = liveWakeRun(agent, root, Date.now(), alive)
  // claimed first, so the daemon starts nothing in between
  claimLane(agent, me, { root, sticky: true, force: true })
  if (run) {
    try {
      ;(deps.kill ?? killRound)(run.pid)
      for (let i = 0; alive(run.pid) && i < 100; i++) await new Promise((r) => setTimeout(r, 100))
      if (alive(run.pid)) throw new Error(`the round (pid ${run.pid}) is still running after 10 s`)
    } catch (err) {
      releaseLane(agent, me.session, { root, force: true })
      throw err
    }
    patchWakeRecord(agent, { run: undefined }, root)
    out.push(`stopped the round (pid ${run.pid}, since ${run.startedAt})${run.log ? `; its transcript: ${run.log}` : ''}`)
  }
  patchWakeRecord(agent, { hold: undefined, fail: undefined }, root)
  await setState(agent, 'working', { session: me.session, why: 'took the lane', turn: true, stateRoot: root, exec })
  if (exec) {
    const r = await exec.query<{ id: string; title: string; status: string }>(`SELECT id, title, status FROM tasks WHERE owner = $1 AND status IN ('claimed','in_progress') ORDER BY updated DESC`, [agent])
    out.push(r.rows.length ? `unfinished tasks, now this window's (newest first):\n${r.rows.map((t) => `  ${t.id} (${t.status}) ${t.title}`).join('\n')}` : 'no unfinished tasks')
    await recordEvent({ kind: 'agent.lane.taken', source: 'cli:lane', payload: { agent, by: tag(agent, me), from: before ? tag(agent, before) : null, pid: run?.pid ?? null }, dedupKey: `agent.lane.taken:${agent}:${Date.now()}` }, exec).catch(() => {})
  }
  out.push(`${tag(agent, me)} holds the lane until: bion lane release ${agent} (or the window closes). No round starts before that.`)
  out.push(`Check git status in ${agent}'s repos first: the round may have left uncommitted work.`)
  return out
}

/** The window answers a round's request: the one send a session may make without the lane. */
export async function answerAsk(agent: string, id: string, status: 'done' | 'refused', result: string, me: Caller | null, deps: LaneDeps = {}): Promise<string> {
  if (me?.kind === 'round') throw new Error('a request is answered from the window, not from a round')
  if (!result.trim()) throw new Error('--result is required')
  const a = openAsk(agent, id, deps.root)
  await (deps.mail ?? sendAndNotify)({
    from: agent, to: deskFor(agent), intent: 'report', refs: [],
    fields: { request: `${a.id}: ${a.action}`, outcome: status, result, 'asked-by': a.from, 'sent-by': me ? tag(agent, me) : `${agent}/shell`, at: new Date().toISOString() },
    note: `Window ${status === 'done' ? 'did' : 'refused'} the request ${a.id}. See result.`,
  })
  closeAsk(agent, id, status, result, deps.root) // after the mail: a failed send leaves it open
  return `${a.id} ${status}`
}

export function laneStatus(agent: string, root?: string): string {
  const h = laneHolder(agent, root), run = liveWakeRun(agent, root)
  const step = h?.kind === 'round' ? latestStep(run?.log ?? null) : null
  const lines = [h ? `${agent}: held by ${tag(agent, h)} since ${h.since}${h.sticky ? ' (takeover)' : ''}${step ? `; latest step: ${step}` : ''}` : `${agent}: free`]
  for (const a of openAsks(agent, root)) lines.push(`  ${a.id} open, phone: ${a.phone ?? 'not sent'}: ${a.action} (${a.why}), from ${a.from}`)
  const last = readAsks(agent, root).filter((a) => a.status !== 'open').at(-1)
  if (last) lines.push(`  ${last.id} ${last.status}: ${last.action}; ${last.result}`)
  return lines.join('\n')
}

async function main(): Promise<void> {
  const { positional, flags } = parseMailArgv(process.argv.slice(2))
  const [cmd, agent, id] = positional
  const known = (a: string | undefined): string => {
    if (!a || !(IMPLEMENTER_IDS as readonly string[]).includes(a)) throw new Error(USAGE)
    return a
  }
  const me = callerFromEnv()
  if (cmd === 'status') console.log((agent ? [known(agent)] : [...IMPLEMENTER_IDS]).map((a) => laneStatus(a)).join('\n'))
  else if (cmd === 'take') console.log((await takeLane(known(agent), me, { exec: pool() })).join('\n'))
  else if (cmd === 'release') {
    const who = laneHolder(known(agent))
    // a round is not released but stopped, and only `take` does that; a plain shell (a person) may free a window's hold
    if (!who) console.log(`${agent}'s lane is free`)
    else if (who.kind === 'round') throw new Error(`the holder is a round: wait for it, or bion lane take ${agent}`)
    else if (me && me.session !== who.session) throw new Error(`the holder is ${tag(agent!, who)}, not this session`)
    else { releaseLane(agent!, who.session, { force: true }); console.log(`${agent}'s lane is free: the daemon's rounds take its mail again`) }
  } else if (cmd === 'ask') {
    if (!flags.action || !flags.why) throw new Error(USAGE)
    const a = addAsk(known(agent), { action: flags.action, cwd: flags.in ?? null, why: flags.why, from: me ? tag(agent!, me) : `${agent}/shell` })
    console.log(`${a.id}: asked. The daemon sends it to Forces's phone with YES and NO; the answer goes to ${deskFor(agent!)} by mail.`)
  } else if (cmd === 'phone' && id) {
    const a = openAsk(known(agent), id)
    if (a.phone === 'offered') throw new Error(`${id} is on the phone already`)
    setPhone(agent!, id, 'wanted')
    console.log(`${id}: the daemon sends it to Forces's phone within seconds. A tap there answers it; the outcome goes to ${deskFor(agent!)} by mail.`)
  } else if (cmd === 'push') {
    if (!flags.directive || flags.directive === 'true') throw new Error(USAGE)
    requireLane(known(agent), 'push', undefined, me)
    const tell = async (title: string, message: string, key: string): Promise<void> => { // unlike pushForces, throws when it cannot be queued
      await enqueueOutbox({ kind: 'notify', payload: { title, message, priority: 3, tags: ['bion'] }, dedupKey: key }, pool())
      await drainOutbox().catch(() => {})
    }
    console.log(await guardedPush({ agent: agent!, by: me ? tag(agent!, me) : `${agent}/shell`, directive: flags.directive, repo: repoPath(), tell, check: flags.check === 'true' }))
  } else if (cmd === 'restart') {
    if (!flags.grant) throw new Error(USAGE)
    requireLane(known(agent), 'restart the daemon', undefined, me)
    const r = await requestRestart(agent!, flags.grant, me ? tag(agent!, me) : `${agent}/shell`, pool())
    console.log(`restart asked on mail ${r.grant.slice(0, 8)}: the daemon starts no new round, waits for the running ones to end, then restarts and mails ${deskFor(agent!)}.`)
  } else if (cmd === 'withdraw' && id) {
    if (me?.kind === 'round' && process.env.BION_AGENT !== known(agent)) throw new Error("a round withdraws only its own agent's requests")
    requireLane(known(agent), 'withdraw a request', undefined, me)
    if (!flags.result || flags.result === 'true') throw new Error('--result is required')
    closeAsk(agent!, id, 'refused', `Withdrawn by ${me ? tag(agent!, me) : `${agent}/shell`}: ${flags.result}`) // no mail: the round's report says it
    console.log(`${id} withdrawn; nothing ran`)
  } else if ((cmd === 'done' || cmd === 'refuse') && id) console.log(await answerAsk(known(agent), id, cmd === 'done' ? 'done' : 'refused', flags.result ?? '', me))
  else throw new Error(USAGE)
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
    .then(() => closePool())
    .then(() => process.exit())
    .catch((err) => {
      console.error('bion lane:', (err as Error).message)
      process.exit(1)
    })
}
