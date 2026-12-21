import { isAsleep, readState, unreadCount } from './agentState.js'
import type { Executor } from '../db/pool.js'

// Comms hardening H6: every agent at a glance, for Desktop's `agent_status` tool and `bion status`. One row per agent: state and since,
// unread count, current task, last packet in and out, last daemon wake, and a fault when it has sat quiet over 10 minutes with mail unread.

export const STATUS_AGENTS = ['kov', 'kov2', 'kov3', 'kov4', 'desktop', 'desktop2', 'desktop3', 'desktop4'] as const

export interface AgentStatusRow {
  agent: string
  state: string
  since: string | null
  unread: number
  task: string | null
  lastIn: string | null
  lastOut: string | null
  lastWake: string | null
  asleep: boolean
  fault: string | null
}

export async function agentStatusRows(exec: Executor, opts: { stateRoot?: string; mailRoot?: string; now?: Date; agents?: readonly string[] } = {}): Promise<AgentStatusRow[]> {
  const now = (opts.now ?? new Date()).getTime()
  const rows: AgentStatusRow[] = []
  for (const agent of opts.agents ?? STATUS_AGENTS) {
    const st = readState(agent, opts.stateRoot)
    const unread = unreadCount(agent, opts.mailRoot)
    const [inn, out, wake] = await Promise.all([
      exec.query<{ ts: Date }>(`SELECT max(ts) AS ts FROM messages WHERE recipient = $1`, [agent]),
      exec.query<{ ts: Date }>(`SELECT max(ts) AS ts FROM messages WHERE sender = $1`, [agent]),
      exec.query<{ ts: Date }>(`SELECT max(ts) AS ts FROM events WHERE kind = 'agent.wake' AND payload->>'agent' = $1`, [agent]),
    ])
    const iso = (r: { rows: { ts: Date | null }[] }) => (r.rows[0]?.ts ? new Date(r.rows[0].ts).toISOString() : null)
    const state = st?.state ?? 'unknown'
    const quietMin = st ? (now - new Date(st.since).getTime()) / 60_000 : 0
    const fault = (state === 'idle' || state === 'waiting' || state === 'waiting-mail' || state === 'down') && unread > 0 && quietMin > 10
      ? `${state} ${Math.round(quietMin)} min with ${unread} unread` : null
    rows.push({ agent, state, since: st?.since ?? null, unread, task: st?.current_task?.id ?? null, lastIn: iso(inn), lastOut: iso(out), lastWake: iso(wake), asleep: isAsleep(agent, opts.stateRoot), fault })
  }
  return rows
}

export function formatAgentStatus(rows: AgentStatusRow[]): string {
  return rows
    .map((r) => `${r.agent}: ${r.state} since ${r.since ?? '-'}; unread ${r.unread}; task ${r.task ?? '-'}; in ${r.lastIn ?? '-'}; out ${r.lastOut ?? '-'}; wake ${r.lastWake ?? '-'}${r.asleep ? '; ASLEEP' : ''}${r.fault ? `; FAULT: ${r.fault}` : ''}`)
    .join('\n')
}
