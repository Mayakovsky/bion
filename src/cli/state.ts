import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { isAgentState, setState, AGENT_STATES } from '../core/agentState.js'
import { parseMailArgv } from './mail.js'
import { callerFromEnv, claimLane } from '../core/lane.js'
import { isMailWaitCall, isPrimarySession, readHookInput, resolveAgent, str } from './hookInput.js'

// `bion state <agent> <working|idle|waiting|waiting-mail|up|down> [--tool T] [--why W] [--session S]
//  [--cwd C] [--turn] [--no-db]` — the heartbeat verb Claude Code hooks call (§7.1). Flags win over
// the hook's stdin JSON. Always exits 0: a hook must never fail or block Claude Code.

const USAGE = `usage: bion state <agent> <${AGENT_STATES.join('|')}> [--tool T] [--why W] [--session S] [--cwd C] [--turn] [--no-db]`

async function main(): Promise<void> {
  const { positional, flags } = parseMailArgv(process.argv.slice(2))
  const [argAgent, state] = positional
  if (!argAgent || !state || !isAgentState(state)) {
    console.error(USAGE)
    return
  }
  if (!isPrimarySession()) return
  const hook = await readHookInput()
  const agent = resolveAgent(argAgent, flags.session ? { ...hook, session_id: flags.session } : hook)
  if (state === 'working' && isMailWaitCall(hook)) return
  // a window at work holds the lane from its first tool call on, if it is free; a refusal only means this session's state is kept apart
  const me = callerFromEnv(process.env, flags.session ?? str(hook.session_id))
  if (state === 'working' && me?.kind === 'window') { try { claimLane(agent, me) } catch { /* the lane file is busy: the next call tries again */ } }
  const exec = flags['no-db'] ? undefined : (await import('../db/pool.js')).pool()
  const r = await setState(agent, state, {
    tool: flags.tool ?? str(hook.tool_name),
    why: flags.why,
    session: flags.session ?? str(hook.session_id),
    cwd: flags.cwd ?? str(hook.cwd),
    turn: flags.turn === 'true',
    exec,
  })
  if (flags.verbose) console.log(JSON.stringify(r))
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
    .catch((err) => console.error('bion state:', (err as Error).message))
    .finally(async () => {
      try {
        await (await import('../db/pool.js')).closePool()
      } catch {
        /* ignore */
      }
      process.exit(0)
    })
}
