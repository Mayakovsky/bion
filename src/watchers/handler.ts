import { recordEvent } from '../core/events.js'
import { query } from '../db/pool.js'
import { onTestFailure, reactiveMode, type ReactiveDeps, type ReactiveMode, type ReactiveOutcome } from '../loop/reactive.js'
import { collectKovCost } from '../cost/kovCollector.js'
import type { BionEvent } from '../core/types.js'
import type { GitSignal, TestSignal } from './types.js'

// Watcher → Bion: each signal first records an idempotent Bion event (duplicate signals collapse),
// then a test-FAILURE signal runs the reactive engine per the active mode.

export interface TestHandleResult extends Partial<ReactiveOutcome> {
  duplicate: boolean
  passed: boolean
  mode: ReactiveMode
  dispatched: boolean
}

export interface HandleTestSignalOptions {
  /** events.source: 'watcher:test' for local vitest-JSON-file runs (default),
   *  'watcher:ci' for GitHub-Actions-sourced runs — lets a reader tell local vs. remote signal
   *  apart without inspecting payload shape. */
  source?: string
  /** dedup_key namespace prefix. Defaults to 'test', matching every dedup key
   *  recorded before CI polling existed — unchanged for existing callers. CI-sourced signals use
   *  'ci' so a CI run's numeric id can never collide with a local run's `<path>:<mtime>` id even
   *  in the (currently impossible) case they'd otherwise coincide. */
  dedupPrefix?: string
}

export async function handleTestSignal(
  signal: TestSignal,
  deps: ReactiveDeps,
  opts: HandleTestSignalOptions = {},
): Promise<TestHandleResult> {
  const mode = deps.mode ?? reactiveMode()
  const source = opts.source ?? 'watcher:test'
  const dedupPrefix = opts.dedupPrefix ?? 'test'
  // A local run is its file and mtime. The branch is only what lay in the folder when it was read: after a restart on another branch the
  // same saved failure was a new event and rang the phone again (26 Dec 2026). Looked up, not keyed: the keys on record keep their form.
  if (source === 'watcher:test' && (await query(
    `SELECT 1 FROM events WHERE kind IN ('test.failed', 'test.passed') AND source = $1 AND payload->>'repo' = $2 AND payload->>'runId' = $3 LIMIT 1`,
    [source, signal.repo, signal.runId],
  )).rows.length) return { duplicate: true, passed: signal.passed, mode, dispatched: false }
  const { deduped } = await recordEvent({
    kind: signal.passed ? 'test.passed' : 'test.failed',
    source,
    payload: {
      repo: signal.repo,
      branch: signal.branch,
      failed: signal.failed,
      total: signal.total,
      failedTests: signal.failedTests,
      runId: signal.runId,
    },
    // Namespaced by repo, same reasoning as handleGitSignal.
    dedupKey: `${dedupPrefix}:${signal.repo}:${signal.branch}:${signal.runId}`,
  })

  if (deduped) return { duplicate: true, passed: signal.passed, mode, dispatched: false }
  if (signal.passed) return { duplicate: false, passed: true, mode, dispatched: false } // nothing to react on a pass

  const outcome = await onTestFailure(signal, deps)
  return { duplicate: false, passed: false, ...outcome }
}

export async function handleGitSignal(signal: GitSignal): Promise<{ duplicate: boolean; event: BionEvent }> {
  const { event, deduped } = await recordEvent({
    kind: signal.event === 'commit' ? 'git.commit' : 'git.branch',
    source: 'watcher:git',
    payload: { repo: signal.repo, branch: signal.branch, sha: signal.sha },
    // Namespaced by repo: shas are already effectively unique across independent
    // repos, so this isn't fixing a real collision — it removes even the theoretical case and
    // makes the events table self-describing without a join back to a repo-path config.
    dedupKey: `git:${signal.event}:${signal.repo}:${signal.sha}`,
  })

  // A commit is the closest thing Bion already observes to "Kov just did
  // a turn" — the trigger the collector was missing. Best-effort, same posture as
  // recordDesktopCostSafely: a scan failure must never affect the git-signal path. Skipped on a
  // duplicate signal (already-seen commit) so a re-run doesn't do redundant work.
  if (!deduped && signal.event === 'commit') {
    try {
      await collectKovCost()
    } catch (err) {
      console.error('[cost] kov collector scan failed (git signal unaffected):', (err as Error).message)
    }
  }

  return { duplicate: deduped, event }
}
