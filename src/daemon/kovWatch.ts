import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { collectKovCost, defaultClaudeProjectsRoot } from '../cost/kovCollector.js'
import { readState } from '../core/agentState.js'
import { recordEvent } from '../core/events.js'
import type { Executor } from '../db/pool.js'

// Daemon-side watch on Kov (coordination overhaul §7.0.3 and §7.1), run once per tick:
//  1. Timer fallback for the kov-collector: scan the Claude Code session logs every `scanIntervalMs`
//     (incremental), so cost.kov events keep landing even when no commit triggers a scan.
//  2. Hook-free second opinion on Kov's state: the newest session log for Kov's cwd written within
//     90 s means "working". When that disagrees with the hooks' state file for more than 2 minutes,
//     record one `agent.state.mismatch` event per disagreement episode.

export interface KovWatchOptions {
  agent?: string
  /** Default 10 minutes. */
  scanIntervalMs?: number
  /** ~/.claude/projects (BION_CLAUDE_PROJECTS_ROOT overrides). */
  projectsRoot?: string
  stateRoot?: string
  /** How recent the newest log must be to count as working. Default 90 s. */
  activeWindowMs?: number
  /** How long a disagreement must last before it is recorded. Default 2 min. */
  mismatchAfterMs?: number
  exec?: Executor
}

export interface KovWatchState {
  lastScanAt: number
  mismatchSince: number | null
  mismatchRecorded: boolean
}

export function createKovWatchState(): KovWatchState {
  return { lastScanAt: 0, mismatchSince: null, mismatchRecorded: false }
}

/** Claude Code's project-folder slug for a cwd: every ':', '\', '/' and '.' becomes '-'. */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[:\\/.]/g, '-')
}

/** mtime (ms) of the newest .jsonl directly under the slug's project folder, or null. */
export function newestLogMtime(projectsRoot: string, slug: string): number | null {
  const dir = join(projectsRoot, slug)
  if (!existsSync(dir)) return null
  let newest: number | null = null
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    try {
      const m = statSync(join(dir, name)).mtimeMs
      if (newest === null || m > newest) newest = m
    } catch {
      /* file vanished mid-scan */
    }
  }
  return newest
}

export interface KovWatchTick {
  scanned: boolean
  hookState: string | null
  logActive: boolean | null
  mismatch: boolean
  recorded: boolean
}

export async function kovWatchTick(ws: KovWatchState, opts: KovWatchOptions = {}, now = Date.now()): Promise<KovWatchTick> {
  const agent = opts.agent ?? 'kov'
  const root = opts.projectsRoot ?? defaultClaudeProjectsRoot()
  const out: KovWatchTick = { scanned: false, hookState: null, logActive: null, mismatch: false, recorded: false }

  if (now - ws.lastScanAt >= (opts.scanIntervalMs ?? 10 * 60_000)) {
    ws.lastScanAt = now
    try {
      await collectKovCost({ root, exec: opts.exec, incremental: true })
      out.scanned = true
    } catch (err) {
      console.error('[kov-watch] collector scan failed:', (err as Error).message)
    }
  }

  const st = readState(agent, opts.stateRoot)
  if (!st?.cwd) return out
  out.hookState = st.state
  const mtime = newestLogMtime(root, projectSlug(st.cwd))
  if (mtime === null) return out
  out.logActive = now - mtime <= (opts.activeWindowMs ?? 90_000)

  // Hooks say busy but the log is quiet, or the log is busy but the hooks say idle/down.
  // waiting / waiting-mail are quiet states: a quiet log agrees with them.
  const hookBusy = st.state === 'working' || st.state === 'up'
  const hookQuiet = st.state === 'idle' || st.state === 'down' || st.state === 'waiting-mail'
  out.mismatch = (hookBusy && !out.logActive && now - new Date(st.ts).getTime() > 90_000) || (hookQuiet && out.logActive)

  if (!out.mismatch) {
    ws.mismatchSince = null
    ws.mismatchRecorded = false
    return out
  }
  ws.mismatchSince ??= now
  if (!ws.mismatchRecorded && now - ws.mismatchSince >= (opts.mismatchAfterMs ?? 120_000)) {
    await recordEvent(
      {
        kind: 'agent.state.mismatch',
        source: 'daemon:kov-watch',
        payload: {
          agent,
          hook_state: st.state,
          hook_ts: st.ts,
          log_active: out.logActive,
          log_mtime: new Date(mtime).toISOString(),
          since: new Date(ws.mismatchSince).toISOString(),
        },
        dedupKey: `agent.state.mismatch:${agent}:${ws.mismatchSince}`,
      },
      opts.exec,
    )
    ws.mismatchRecorded = true
    out.recorded = true
  }
  return out
}
