import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stateDir } from '../core/agentState.js'
import { unanswerable, type Ask } from '../core/lane.js'
import { noticeLog } from './delivery.js'
import type { NotifyFn } from './ntfy.js'

// An ask nobody can answer is a fault, not a wait (Forces's correction to R19, 26 Dec 2026). The heartbeat checker runs this every
// minute: it needs no daemon, so an ask the daemon never sent is found too. Each ask rings once, and again only when it was sent anew
// and that came to nothing as well.

const file = (root?: string): string => join(stateDir(root), 'asks-faulted.json')
const state = (a: Ask): string => `${a.phone ?? 'none'}@${a.phoneAt ?? a.at}`

export async function faultUnanswerable(send: NotifyFn, o: { root?: string; now?: number; startedAt?: string | null } = {}): Promise<string[]> {
  let was: Record<string, string> = {}, names: string[] = []
  try { was = JSON.parse(readFileSync(file(o.root), 'utf8')) } catch { /* none yet */ }
  try { names = readdirSync(stateDir(o.root)) } catch { return [] }
  const lost = names.flatMap((f) => { const agent = /^([\w-]+)\.asks\.json$/.exec(f)?.[1]; return agent ? unanswerable(agent, o).map((a) => ({ agent, a })) : [] })
  const fresh = lost.filter(({ a }) => was[a.id] !== state(a))
  if (!fresh.length) return []
  const why = (a: Ask): string => (a.phone === 'expired' ? 'no tap in time' : a.phone === 'spent' ? 'could not be done or sent' : 'never reached the phone')
  const list = fresh.map(({ agent, a }) => `${a.id} (${agent}, ${a.action.split(' ').slice(0, 2).join(' ')}: ${why(a)})`).join(', ')
  const r = await send({ title: 'Bion approval FAULT', message: `Nobody can answer: ${list}. Nothing ran, and nothing on the phone answers it now. The Desk or you must act.`, priority: 5, tags: ['bion', 'warning'] })
  if (!r.sent) {
    if (r.dryRun) return []
    throw new Error(`ntfy refused the approval fault (${r.status}), trying again at the next check`)
  }
  mkdirSync(dirname(file(o.root)), { recursive: true })
  writeFileSync(file(o.root), JSON.stringify(Object.fromEntries(lost.map(({ a }) => [a.id, state(a)])), null, 2) + '\n', 'utf8')
  noticeLog(`APPROVAL FAULT: nobody can answer ${list}`, o.root)
  return fresh.map(({ a }) => a.id)
}
