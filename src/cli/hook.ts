import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { patchState, setState } from '../core/agentState.js'
import { gate } from '../core/gate.js'
import { deskFor, fieldValue, firstNotice, lastAssistantText, shortNote, statusFields, unreadInjection } from '../core/hookPackets.js'
import { isPrimarySession, readHookInput, resolveAgent, str } from './hookInput.js'
import { sendMail } from './mail.js'
import { callerFromEnv, claimLane, heldByOther, laneNews, pruneSessions, releaseLane, tag } from '../core/lane.js'

// `bion hook <event> <agent>`: the Claude Code hooks of the comms hardening (BION-COMMS-HARDENING-KOV-directive.md, 8 Dec 2026).
// Nothing here relies on the model remembering a rule:
// Two sessions of one agent can be open (core/lane.ts): a session that does not hold the lane records its own state and is told what the
// holder is doing; it sends no packet, is not gated, and is given no mail.
//   session-start  state up, the session's folder kept for a daemon wake, unread mail injected into the context (H3)
//   prompt         state working (a new turn), unread mail injected (H3)
//   notify         Claude Code waits on a person (permission, idle prompt, input): a status packet to Desktop at once (H2)
//   stop           the hook sends the status packet when the turn ended without one (H2), then the Stop gate (H1)
//   stop-failure   the turn ended on an error: a status packet with the reason (H2)
//   session-end    state down and a status packet (H2)
// Always exits 0 and never throws: a hook must not fail or trap Claude Code. A `claude -p` sub-session is never handled.

const EVENTS = ['session-start', 'prompt', 'notify', 'stop', 'stop-failure', 'session-end'] as const
type HookEvent = (typeof EVENTS)[number]

async function status(agent: string, note: string, session?: string, extra: Record<string, string> = {}): Promise<boolean> {
  // `at` makes each packet unique: Bion drops a packet identical to an earlier one, and "session ended: other" repeats word for word
  const args = { from: agent, to: deskFor(agent), intent: 'status', refs: [], fields: { ...statusFields(agent), ...extra, 'sent-by': tag(agent, callerFromEnv(process.env, session)), at: new Date().toISOString() }, note: shortNote(note) || 'status' }
  const r = await sendMail(args) // hook packets never live-notify (Desk 11 Dec spec, rule A)
  return !!r.message?.id
}

/** What a session is told at its start and at each prompt: a window, what the round did or asks (the person sees that too); the holder, its unread mail. */
function inject(event: string, agent: string, session: string | undefined): void {
  const news = callerFromEnv(process.env, session ?? '-')!.kind === 'window' ? laneNews(agent, session) : null
  const text = [news?.context, heldByOther(agent, session) ? null : unreadInjection(agent)].filter(Boolean).join('\n')
  if (text) process.stdout.write(JSON.stringify({ ...(news ? { systemMessage: news.person } : {}), hookSpecificOutput: { hookEventName: event, additionalContext: text } }) + '\n')
}

export async function runHook(event: HookEvent, argAgent: string, hook: Record<string, unknown>): Promise<void> {
  const agent = resolveAgent(argAgent, hook)
  const session = str(hook.session_id)
  const cwd = str(hook.cwd)
  const exec = (await import('../db/pool.js')).pool()
  const me = callerFromEnv(process.env, session)
  // a prompt is the start of work; a round holds from its launch. An opened window nobody has typed in holds nothing
  if (me && (event === 'prompt' || (event === 'session-start' && me.kind === 'round'))) { try { claimLane(agent, me) } catch { /* busy: the first tool call tries again */ } }
  const other = !!heldByOther(agent, session)
  switch (event) {
    case 'session-start': {
      await setState(agent, 'up', { session, cwd, why: `session start (${str(hook.source) ?? 'startup'})`, turn: true, exec })
      if (cwd && !other) patchState(agent, { session_cwd: cwd })
      pruneSessions(agent)
      inject('SessionStart', agent, session)
      return
    }
    case 'prompt': {
      await setState(agent, 'working', { session, cwd, why: 'prompt', turn: true, exec })
      inject('UserPromptSubmit', agent, session)
      return
    }
    case 'notify': {
      const kind = str(hook.notification_type) ?? 'notification'
      const message = str(hook.message) ?? ''
      await setState(agent, 'waiting', { session, cwd, why: `${kind}: ${fieldValue(message, 80)}`, exec })
      if (other) return
      if (kind === 'idle_prompt') releaseLane(agent, session) // the turn is over, also when it was interrupted (no Stop hook then)
      if (firstNotice(agent, `${kind}:${message}`)) await status(agent, `waiting: ${kind}`, session, { prompt: fieldValue(message) || kind })
      return
    }
    case 'stop': {
      // another session holds this agent's lane and its mail: the gate must not order this one to poll what it was told to leave
      if (other) {
        await setState(agent, 'idle', { session, cwd, why: 'turn ended; another session holds the lane', exec })
        process.stdout.write('{}\n')
        return
      }
      const d = await gate(agent, { session_id: session, cwd, stop_hook_active: hook.stop_hook_active === true }, {
        exec,
        autoReport: () => status(agent, lastAssistantText(hook) || 'turn ended', session),
      })
      if (!d.reason) releaseLane(agent, session)
      process.stdout.write(JSON.stringify(d.output) + '\n')
      return
    }
    case 'stop-failure': {
      const why = str(hook.error) ?? str(hook.error_details) ?? str(hook.reason) ?? 'unknown'
      await setState(agent, 'waiting', { session, cwd, why: `error: ${fieldValue(why, 80)}`, exec })
      if (other) return
      releaseLane(agent, session)
      await status(agent, `error: ${why}`, session, { error: fieldValue(why) })
      return
    }
    case 'session-end': {
      const why = str(hook.reason) ?? 'other'
      await setState(agent, 'down', { session, cwd, why: `session ended: ${why}`, exec })
      if (other) return
      releaseLane(agent, session, { force: true })
      await status(agent, `session ended: ${why}`, session)
      return
    }
  }
}

async function main(): Promise<void> {
  const [event, argAgent] = process.argv.slice(2)
  if (!event || !argAgent || !(EVENTS as readonly string[]).includes(event)) {
    console.error(`usage: bion hook <${EVENTS.join('|')}> <agent>`)
    if (event === 'stop') process.stdout.write('{}\n')
    return
  }
  if (!isPrimarySession()) {
    if (event === 'stop') process.stdout.write('{}\n') // a claude -p sub-session is never gated
    return
  }
  const hook = await readHookInput()
  await runHook(event as HookEvent, argAgent, hook)
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
    .catch((err) => {
      console.error('bion hook:', (err as Error).message)
      if (process.argv[2] === 'stop') process.stdout.write('{}\n')
    })
    .finally(async () => {
      try {
        await (await import('../db/pool.js')).closePool()
      } catch {
        /* ignore */
      }
      process.exit(0)
    })
}
