import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { gate } from '../core/gate.js'
import { isPrimarySession, readHookInput, resolveAgent } from './hookInput.js'

// `bion gate <agent>` — the agent's Claude Code `Stop` hook (§7.2). Reads the hook JSON on stdin,
// prints the decision JSON on stdout. Always exits 0; on any internal error it allows the stop (an
// unexpected failure here must never trap Claude Code in a loop).

async function main(): Promise<void> {
  const argAgent = process.argv[2]
  if (!argAgent) {
    console.error('usage: bion gate <agent>')
    return
  }
  if (!isPrimarySession()) {
    process.stdout.write('{}\n') // a claude -p sub-session is never gated
    return
  }
  const hook = await readHookInput()
  const agent = resolveAgent(argAgent, hook)
  const { pool } = await import('../db/pool.js')
  const d = await gate(agent, {
    session_id: typeof hook.session_id === 'string' ? hook.session_id : undefined,
    cwd: typeof hook.cwd === 'string' ? hook.cwd : undefined,
    stop_hook_active: hook.stop_hook_active === true,
  }, { exec: pool() })
  process.stdout.write(JSON.stringify(d.output) + '\n')
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main()
    .catch((err) => {
      console.error('bion gate:', (err as Error).message)
      process.stdout.write('{}\n')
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
