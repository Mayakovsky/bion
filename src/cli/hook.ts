import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { patchState, setState } from '../core/agentState.js'
import { gate } from '../core/gate.js'
import { deskFor, fieldValue, firstNotice, lastAssistantText, shortNote, statusFields, unreadInjection } from '../core/hookPackets.js'
import { isPrimarySession, readHookInput, resolveAgent, str } from './hookInput.js'
import { sendMail, liveNotifyDetached, lastNotifiedState, shouldNotifyState } from './mail.js'

// `bion hook <event> <agent>`: the Claude Code hooks of the comms hardening (BION-COMMS-HARDENING-KOV-directive.md, 8 Dec 2026).
// Nothing here relies on the model remembering a rule:
//   session-start  state up, the session's folder kept for a daemon wake, unread mail injected into the context (H3)
//   prompt         state working (a new turn), unread mail injected (H3)
//   notify         Claude Code waits on a person (permission, idle prompt, input): a status packet to Desktop at once (H2)
//   stop           the hook sends the status packet when the turn ended without one (H2), then the Stop gate (H1)
//   stop-failure   the turn ended on an error: a status packet with the reason (H2)
//   session-end    state down and a status packet (H2)
// Always exits 0 and never throws: a hook must not fail or trap Claude Code. A `claude -p` sub-session is never handled.

const EVENTS = ['session-start', 'prompt', 'notify', 'stop', 'stop-failure', 'session-end'] as const
type HookEvent = (typeof EVENTS)[number]

async function status(agent: string, note: string, extra: Record<string, string> = {}, state = 'waiting'): Promise<boolean> {
  // `at` makes each packet unique: Bion drops a packet identical to an earlier one, and "session ended: other" repeats word for word
  const args = { from: agent, to: deskFor(agent), intent: 'status', refs: [], fields: { ...statusFields(agent), ...extra, at: new Date().toISOString() }, note: shortNote(note) || 'status' }
  const r = await sendMail(args)
  // Desk 11 Dec: hook packets live-notify too, but only on a change of state (no repeated "waiting")
  if (r.message?.id && !r.deduped && shouldNotifyState(agent, state)) liveNotifyDetached(state === 'waiting' ? { ...args, note: 'now waiting for mail' } : args, r.message.id)
  return !!r.message?.id
}

function inject(event: string, text: string | null): void {
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) + '\n')
}

export async function runHook(event: HookEvent, argAgent: string, hook: Record<string, unknown>): Promise<void> {
  const agent = resolveAgent(argAgent, hook)
  const session = str(hook.session_id)
  const cwd = str(hook.cwd)
  const exec = (await import('../db/pool.js')).pool()
  switch (event) {
    case 'session-start': {
      await setState(agent, 'up', { session, cwd, why: `session start (${str(hook.source) ?? 'startup'})`, turn: true, exec })
      if (cwd) patchState(agent, { session_cwd: cwd })
      inject('SessionStart', unreadInjection(agent))
      return
    }
    case 'prompt': {
      await setState(agent, 'working', { session, cwd, why: 'prompt', turn: true, exec })
      if (lastNotifiedState(agent) === 'waiting') await status(agent, 'working: new prompt', {}, 'working') // waiting -> working, once
      inject('UserPromptSubmit', unreadInjection(agent))
      return
    }
    case 'notify': {
      const kind = str(hook.notification_type) ?? 'notification'
      const message = str(hook.message) ?? ''
      await setState(agent, 'waiting', { session, cwd, why: `${kind}: ${fieldValue(message, 80)}`, exec })
      if (firstNotice(agent, `${kind}:${message}`)) await status(agent, `waiting: ${kind}`, { prompt: fieldValue(message) || kind })
      return
    }
    case 'stop': {
      const d = await gate(agent, { session_id: session, cwd, stop_hook_active: hook.stop_hook_active === true }, {
        exec,
        autoReport: () => status(agent, lastAssistantText(hook) || 'turn ended'),
      })
      process.stdout.write(JSON.stringify(d.output) + '\n')
      return
    }
    case 'stop-failure': {
      const why = str(hook.error) ?? str(hook.error_details) ?? str(hook.reason) ?? 'unknown'
      await setState(agent, 'waiting', { session, cwd, why: `error: ${fieldValue(why, 80)}`, exec })
      await status(agent, `error: ${why}`, { error: fieldValue(why) }, 'error')
      return
    }
    case 'session-end': {
      const why = str(hook.reason) ?? 'other'
      await setState(agent, 'down', { session, cwd, why: `session ended: ${why}`, exec })
      await status(agent, `session ended: ${why}`, {}, 'down')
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
