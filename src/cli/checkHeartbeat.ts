import '../daemonEnv.js' // first: the phone topic, which env.ts no longer loads
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { repoPath } from '../paths.js'
import { isDaemonAlive, readHeartbeat, heartbeatPath } from '../daemon/heartbeat.js'
import { notifyForces, type NotifyFn, type NotifyInput } from '../notify/ntfy.js'
import { stateDir } from '../core/agentState.js'
import { adoptUnnoticed, faultBlocked, faultUndelivered } from '../notify/delivery.js'
import { faultUnanswerable } from '../notify/askFault.js'
import { faultForces, faultStalled } from '../notify/stall.js'
import { guardDisk, stampChecker } from '../notify/machine.js'
import { checkMirror } from '../notify/mirror.js'
import { liveWakeRun, pidAlive } from '../core/wakeRecord.js'

const execFileAsync = promisify(execFile)

// `bion check-heartbeat` — a standalone liveness
// probe, deliberately NOT part of the daemon: the whole point is to notice when the daemon
// itself is dead, so it can't depend on the daemon (or its DB pool) to run. No DB access here —
// just a heartbeat-file read + a direct ntfy POST. Its threshold (below) is deliberately looser than
// `isDaemonAlive`'s 120s default that `bion status` uses for its own "down" display.
//
// Edge-triggered, not level-triggered: alerts once on the healthy->stale transition, once more
// on stale->healthy (recovery), and stays silent on every other check — a daemon down for six
// hours produces one alert, not one every poll interval.
//
// Anti-flapping: the stale edge needs STALE_CONSECUTIVE_CHECKS stale readings IN A ROW before it
// pages, and the threshold is 180s. The daemon now heartbeats on its own 15s timer, so a healthy
// reading is ~0-20s; 180s plus two consecutive 60s checks means a real outage still pages within
// roughly 4-5 minutes, while one late reading (a briefly blocked event loop, a half-read file) is
// absorbed silently. A "recovered" push only ever follows a "DOWN" push, so absorbed blips produce
// no notice at all, in either direction.
//
// Two distinct pages, same edge-triggered shape: DOWN (heartbeat stale = process dead or event loop
// blocked) and STUCK (heartbeat fresh but no tick has finished for STUCK_MAX_AGE_MS = process alive,
// loop not making progress). A dead process only ever pages DOWN.
//
// Boot/logon awareness: the PC is shut down nightly and the daemon only launches at interactive logon
// (BionDaemon's AtLogOn trigger), so the previous night's heartbeat is always stale at first boot —
// that is "the machine was off", not an outage. Staleness is therefore measured from the LATER of the
// heartbeat and (interactive logon + LOGON_GRACE_MS), nothing pages before anyone has logged in, and
// state carried over from before the last boot is dropped silently (no orphan "recovered" push). A
// daemon that does NOT come up after logon still pages, with a message saying so. If the session probe
// fails, none of this applies and the plain threshold rules above decide — a probe failure can only
// make this checker noisier, never quieter.
//
// Resurrection (Desktop's directive cbd371ef, 22 Dec 2026): where DOWN would page, the checker first starts the daemon again. Limits:
// RESTART_MAX tries in any hour, RESTART_EVERY_MS apart; when the last of them did not help, one more page says so. The count
// outlives a recovery, so a daemon that dies again and again is not restarted without end. Nothing is started before logon (the
// daemon needs the desktop), and a hung daemon is not killed while a round runs inside it. The try is saved before the page goes
// out: with no network the page fails, the restart does not. A page ntfy refuses counts as not sent and is tried again.
// To keep the daemon down on purpose: Disable-ScheduledTask BionDaemon.

export const STALE_MAX_AGE_MS = 180_000
export const STALE_CONSECUTIVE_CHECKS = 2
// STUCK = the process is alive (heartbeat fresh) but no tick has FINISHED for this long. The daemon's
// heartbeat timer proves liveness only; lastTickTs (or startedAt, before the first tick) proves work.
// The longest legitimate tick is the first CI poll after a restart (~62 s measured, bounded at ~150 s
// by CI_POLL_BUDGET_MS plus one call timeout), so 10 minutes leaves >4x margin over even the bounded
// worst case; with the consecutive-check rule a wedged loop pages in about 11-12 minutes.
export const STUCK_MAX_AGE_MS = 600_000
// How long after interactive logon the daemon gets to start beating before its absence counts. The
// daemon launches the instant the AtLogOn trigger fires and wrote its first heartbeat ~16 s later
// (measured); BionDaemon's Restart-on-failure retries up to 3 times at 1-minute intervals, so 4 minutes
// covers a normal start AND every scheduled retry. A DOWN then still needs STALE_MAX_AGE_MS more plus
// STALE_CONSECUTIVE_CHECKS, i.e. a daemon that never starts pages roughly 7-8 minutes after logon.
export const LOGON_GRACE_MS = 240_000
export const RESTART_MAX = 3
export const RESTART_EVERY_MS = 5 * 60_000
const RESTART_WINDOW_MS = 60 * 60_000

interface AlertState {
  alerted: boolean
  since?: string
  /** Consecutive stale checks seen so far while not yet alerted. */
  staleStreak?: number
  /** STUCK edge, tracked separately from DOWN so each pages and recovers on its own. */
  stuckAlerted?: boolean
  stuckSince?: string
  stuckStreak?: number
  /** When the checker started the daemon in the last hour. */
  restarts?: string[]
  /** The "restarts keep failing" page went out for this outage. */
  gaveUp?: boolean
  /** When this state was last written; lets a later boot recognise state left over from before it. */
  updatedAt?: string
}

/** What the machine says about the current boot and interactive session. */
export interface SessionInfo {
  /** Epoch ms of the last boot. */
  bootMs: number
  /** Epoch ms the user's interactive session began, or null if nobody is logged in. */
  logonMs: number | null
}
export type SessionProbe = () => Promise<SessionInfo | null>

// Source of truth for logon time: the start time of the user's interactive (non-zero session)
// explorer.exe, which the shell launches at logon and which is exactly when the AtLogOn trigger fires
// (measured 10-28: explorer 08:28:17, daemon launch 08:28:17.6). Win32_LogonSession can't be mapped to a
// user without several joins, and quser isn't present on Home editions. One CIM round trip, ~350 ms,
// and only made when a stale/alerted state actually needs it. Caveat: if explorer itself restarts
// mid-session the logon time moves later, which can only DELAY a DOWN page by one grace period.
const PROBE_SCRIPT = [
  "$b=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
  '$me=[Environment]::UserName; $l=$null',
  "foreach($p in Get-CimInstance Win32_Process -Filter \"Name='explorer.exe'\"){",
  '  if($p.SessionId -eq 0){continue}',
  '  $o=Invoke-CimMethod -InputObject $p -MethodName GetOwner',
  '  if($o.User -eq $me){$t=$p.CreationDate.ToUniversalTime(); if($l -eq $null -or $t -lt $l){$l=$t}}',
  '}',
  "ConvertTo-Json @{boot=$b; logon=$(if($l){$l.ToString('o')}else{$null})} -Compress",
].join('; ')

export async function probeSession(): Promise<SessionInfo | null> {
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PROBE_SCRIPT], {
      timeout: 15_000,
      windowsHide: true,
    })
    const j = JSON.parse(stdout.trim()) as { boot: string; logon: string | null }
    const bootMs = new Date(j.boot).getTime()
    if (Number.isNaN(bootMs)) return null
    return { bootMs, logonMs: j.logon ? new Date(j.logon).getTime() : null }
  } catch {
    return null
  }
}

function statePath(): string {
  return repoPath('.bion', 'daemon', 'heartbeat-alert-state.json')
}

function readState(path = statePath()): AlertState {
  if (!existsSync(path)) return { alerted: false }
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as AlertState
  } catch {
    return { alerted: false }
  }
}

function writeState(state: AlertState, path = statePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(state, null, 2), 'utf8')
}

/** What one restart try came to: `started` = the task was started, `failed` = it could not be, `held` / `off` = left alone on purpose. */
export interface RestartResult {
  outcome: 'started' | 'failed' | 'held' | 'off'
  why: string
}
export type RestartFn = () => Promise<RestartResult>

/** Agents with a round running now. */
function liveRounds(): string[] {
  const dir = stateDir()
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.wake.json')).map((f) => f.slice(0, -'.wake.json'.length)).filter((a) => liveWakeRun(a))
}

/** Start the BionDaemon task again. A daemon that hangs (its process is alive, its heartbeat is not) is stopped first. */
export async function restartDaemon(): Promise<RestartResult> {
  try {
    const { stdout } = await execFileAsync('schtasks', ['/query', '/tn', 'BionDaemon', '/xml'], { timeout: 15_000, windowsHide: true })
    if (/<Settings>[\s\S]*<Enabled>false<\/Enabled>[\s\S]*<\/Settings>/.test(stdout)) return { outcome: 'off', why: 'the task BionDaemon is disabled' }
    const hb = readHeartbeat()
    if (hb && pidAlive(hb.pid)) {
      const rounds = liveRounds()
      if (rounds.length) return { outcome: 'held', why: `pid ${hb.pid} hangs, but a round is running (${rounds.join(', ')}) and a restart would kill it` }
    }
    // also ends a launch wrapper that is waiting to retry; kills the pid only if it really is the daemon
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', repoPath('scripts', 'stop-daemon.ps1')], { timeout: 40_000, windowsHide: true })
    await execFileAsync('schtasks', ['/run', '/tn', 'BionDaemon'], { timeout: 15_000, windowsHide: true })
    return { outcome: 'started', why: 'task BionDaemon started' }
  } catch (err) {
    return { outcome: 'failed', why: ((err as { stderr?: string }).stderr || (err as Error).message).trim().split('\n')[0]! }
  }
}

export interface CheckDeps {
  hbPath?: string
  statePath?: string
  notify?: NotifyFn
  now?: number
  /** Boot/logon probe override (tests). Defaults to the real CIM probe. */
  session?: SessionProbe
  /** Starts the daemon again; without it nothing is restarted (tests). The real checker passes restartDaemon. */
  restart?: RestartFn
}

export type CheckOutcome =
  | 'alerted-stale'
  | 'alerted-restarts-failing'
  | 'alerted-recovered'
  | 'pending-stale'
  | 'quiet-stale'
  | 'quiet-healthy'
  | 'quiet-prelogon'
  | 'quiet-grace'
  | 'alerted-stuck'
  | 'alerted-stuck-recovered'
  | 'pending-stuck'
  | 'quiet-stuck'

export interface CheckResult {
  outcome: CheckOutcome
  ageMs: number | null
  /** Present only when the session probe ran this check (diagnostics for the log line). */
  session?: SessionInfo | null
  /** Present only when this check tried a restart. */
  restart?: RestartResult
}

export async function checkHeartbeat(deps: CheckDeps = {}): Promise<CheckResult> {
  const hbPath = deps.hbPath ?? heartbeatPath()
  const sPath = deps.statePath ?? statePath()
  const send = deps.notify ?? notifyForces
  const notify = async (i: NotifyInput): Promise<void> => {
    const r = await send(i)
    if (!r.sent && !r.dryRun) throw new Error(`ntfy refused "${i.title}" (${r.status}), trying again at the next check`)
  }
  const now = deps.now ?? Date.now()
  const stamp = (s: AlertState): AlertState => ({ ...s, updatedAt: new Date(now).toISOString() })

  const hb = readHeartbeat(hbPath)
  const alive = isDaemonAlive(hbPath, STALE_MAX_AGE_MS, now)
  const ageMs = hb ? now - new Date(hb.ts).getTime() : null
  let state = readState(sPath)
  // carried through every reset below except a reboot's
  const recent = (): { restarts?: string[] } => {
    const restarts = (state.restarts ?? []).filter((t) => now - new Date(t).getTime() < RESTART_WINDOW_MS)
    return restarts.length ? { restarts } : {}
  }

  // Ask the machine about boot/logon only when it can change the answer: the heartbeat is stale, or
  // there is alert state that might be left over from before a reboot. Healthy minutes stay free.
  const needsProbe = !alive || state.alerted || !!state.staleStreak || !!state.stuckAlerted || !!state.stuckStreak
  const session = needsProbe ? await (deps.session ?? probeSession)().catch(() => null) : undefined

  // State written before the last boot describes a previous life; drop it silently so a morning
  // start can't emit an orphan "recovered" (or inherit a stale streak and page on its first check).
  if (session) {
    const wrote = state.updatedAt ?? state.since ?? state.stuckSince
    if (wrote && new Date(wrote).getTime() < session.bootMs) {
      state = { alerted: false }
      writeState(stamp(state), sPath) // persist the drop, or every later check would re-probe for nothing
    }
  }

  if (!alive) {
    // A dead process is DOWN only. Any STUCK episode is dropped silently so it can't also page (or
    // later send a spurious "ticks resumed") on top of the DOWN/recovered pair.
    state.stuckAlerted = false
    state.stuckStreak = 0
    delete state.stuckSince

    const hbMs = hb ? new Date(hb.ts).getTime() : 0
    let failedToStart = false
    if (session) {
      if (session.logonMs === null) {
        // Nobody is logged in. If the daemon never beat this boot it simply cannot have started yet
        // (it launches at logon): silent. If it DID beat this boot, the session ending killed it — a
        // real failure — and the normal DOWN rules below apply.
        if (hbMs < session.bootMs) {
          writeState(stamp({ alerted: false, ...recent() }), sPath)
          return { outcome: 'quiet-prelogon', ageMs, session }
        }
      } else if (hbMs < session.logonMs) {
        // Logged in, but the daemon hasn't beaten since logon. Grace for it to launch, then the usual
        // staleness threshold counted from the end of the grace window.
        const graceEnd = session.logonMs + LOGON_GRACE_MS
        if (now - graceEnd <= STALE_MAX_AGE_MS) {
          if (!state.alerted) writeState(stamp({ ...state, alerted: false, staleStreak: 0 }), sPath)
          return { outcome: 'quiet-grace', ageMs, session }
        }
        failedToStart = true
      }
    }

    const streak = (state.staleStreak ?? 0) + 1
    if (!state.alerted && streak < STALE_CONSECUTIVE_CHECKS) {
      writeState(stamp({ ...state, alerted: false, staleStreak: streak }), sPath)
      return { outcome: 'pending-stale', ageMs, session }
    }

    // Down for certain: start it again, then page.
    const { restarts = [] } = recent()
    const last = restarts.length ? new Date(restarts[restarts.length - 1]!).getTime() : 0
    const due = now - last >= RESTART_EVERY_MS
    const spent = restarts.length >= RESTART_MAX
    let restart: RestartResult | undefined
    if (deps.restart && due && !spent && session?.logonMs !== null) {
      const tried = [...restarts, new Date(now).toISOString()]
      writeState(stamp({ ...state, staleStreak: streak, restarts: tried }), sPath) // first: a check cut off here has still used its try
      restart = await deps.restart()
      if (restart.outcome === 'started' || restart.outcome === 'failed') restarts.push(tried[tried.length - 1]!)
    }
    state = { ...state, staleStreak: streak, restarts }
    writeState(stamp(state), sPath)

    if (!state.alerted) {
      const cause = failedToStart
        ? `daemon failed to come up after logon: no heartbeat since the interactive logon at ${new Date(session!.logonMs!).toISOString()} (${Math.round((now - session!.logonMs!) / 60000)} min ago; grace ${LOGON_GRACE_MS / 60000} min). The scheduled task BionDaemon did not start it or it exited.`
        : `heartbeat stale (${hb ? `${Math.round(ageMs! / 1000)}s` : 'no heartbeat file at all'}, threshold ${STALE_MAX_AGE_MS / 1000}s): the daemon crashed, hangs, or its task did not survive a session/logon boundary.`
      let action = ''
      if (restart?.outcome === 'started') action = ` Restarting it now (try ${restarts.length} of ${RESTART_MAX}); a "recovered" follows if it holds.`
      else if (restart?.outcome === 'failed') action = ` Restart try ${restarts.length} of ${RESTART_MAX} failed: ${restart.why}.`
      else if (restart) action = ` Not restarted: ${restart.why}.`
      else if (deps.restart && session?.logonMs === null) action = ' Not restarted: nobody is logged in; it starts at the next logon.'
      else if (deps.restart && spent) action = ` Not restarted: ${RESTART_MAX} restarts in the last hour did not hold.`
      else if (deps.restart) action = ' The last restart was under 5 min ago; the next try follows.'
      await notify({
        title: 'Bion daemon DOWN',
        message: `${cause}${action} If it stays down: "bion status", .bion/daemon/daemon.log, then "schtasks /run /tn BionDaemon".`,
        priority: 5,
        tags: ['bion', 'daemon', 'warning', 'rotating_light'],
      })
      writeState(stamp({ ...state, alerted: true, since: new Date(now).toISOString(), gaveUp: spent }), sPath)
      return { outcome: 'alerted-stale', ageMs, session, restart }
    }
    if (deps.restart && spent && due && !state.gaveUp) {
      await notify({
        title: 'Bion daemon: restarts keep failing',
        message: `still down after ${RESTART_MAX} restarts in the last hour. No agent can be woken. Look at .bion/daemon/daemon.log on the box. The next try comes when the oldest is an hour old.`,
        priority: 5,
        tags: ['bion', 'daemon', 'warning', 'rotating_light'],
      })
      writeState(stamp({ ...state, gaveUp: true }), sPath)
      return { outcome: 'alerted-restarts-failing', ageMs, session }
    }
    return { outcome: 'quiet-stale', ageMs, session, restart }
  }

  // Process is alive from here on.
  if (state.alerted) {
    const downSince = state.since ? new Date(state.since).getTime() : now
    const outageMin = Math.round((now - downSince) / 60000)
    await notify({
      title: 'Bion daemon recovered',
      message: `heartbeat fresh again (pid ${hb!.pid}, tick ${hb!.tick}). Was down ~${outageMin} min.`,
      priority: 3,
      tags: ['bion', 'daemon', 'white_check_mark'],
    })
    writeState(stamp({ alerted: false, ...recent() }), sPath) // also clears any stale stuck/streak fields: a fresh process starts clean
    return { outcome: 'alerted-recovered', ageMs, session }
  }

  // "Still doing work?" Reference point is the last finished tick, or the process start before the
  // first tick finishes. A file with neither (older daemon) can't be judged, so it is never stuck. A
  // fresh start cannot read as stuck inside the logon grace by construction: startedAt is no earlier than
  // the logon and STUCK_MAX_AGE_MS (10 min) is longer than LOGON_GRACE_MS (4 min).
  const ref = hb!.lastTickTs ?? hb!.startedAt
  const sinceWorkMs = ref ? now - new Date(ref).getTime() : null
  const stuck = sinceWorkMs !== null && sinceWorkMs > STUCK_MAX_AGE_MS

  if (stuck && !state.stuckAlerted) {
    const streak = (state.stuckStreak ?? 0) + 1
    if (streak < STALE_CONSECUTIVE_CHECKS) {
      writeState(stamp({ ...state, staleStreak: 0, stuckStreak: streak }), sPath)
      return { outcome: 'pending-stuck', ageMs, session }
    }
    const mins = Math.round(sinceWorkMs! / 60000)
    await notify({
      title: 'Bion daemon STUCK',
      message: `process is alive (pid ${hb!.pid}, heartbeat ${Math.round(ageMs! / 1000)}s old) but no tick has finished in ${mins} min. Last finished tick: ${hb!.lastTickTs ? `#${hb!.tick} at ${hb!.lastTickTs}` : `none since start at ${hb!.startedAt}`}. Likely a hung outside call or wedged loop — check .bion/daemon/daemon.log, restart via "schtasks /end /tn BionDaemon" then "/run".`,
      priority: 5,
      tags: ['bion', 'daemon', 'warning', 'hourglass'],
    })
    writeState(stamp({ alerted: false, ...recent(), stuckAlerted: true, stuckSince: new Date(now).toISOString() }), sPath)
    return { outcome: 'alerted-stuck', ageMs, session }
  }

  if (!stuck && state.stuckAlerted) {
    const mins = Math.round((now - (state.stuckSince ? new Date(state.stuckSince).getTime() : now)) / 60000)
    await notify({
      title: 'Bion daemon ticks resumed',
      message: `ticks are finishing again (pid ${hb!.pid}, tick ${hb!.tick}). Was stuck ~${mins} min.`,
      priority: 3,
      tags: ['bion', 'daemon', 'white_check_mark'],
    })
    writeState(stamp({ alerted: false, ...recent() }), sPath)
    return { outcome: 'alerted-stuck-recovered', ageMs, session }
  }

  if (stuck) return { outcome: 'quiet-stuck', ageMs, session } // already paged; stay silent

  // Healthy: drop any absorbed-blip streaks so the next blip counts from zero.
  if (state.staleStreak || state.stuckStreak) writeState(stamp({ alerted: false, ...recent() }), sPath)
  return { outcome: 'quiet-healthy', ageMs, session }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  checkHeartbeat({ restart: restartDaemon })
    .then((r) => {
      const sess =
        r.session === undefined
          ? ''
          : r.session === null
            ? ' session=probe-failed'
            : ` boot=${new Date(r.session.bootMs).toISOString()} logon=${r.session.logonMs === null ? 'none' : new Date(r.session.logonMs).toISOString()}`
      console.log(`[check-heartbeat] ${r.outcome} (age=${r.ageMs === null ? 'n/a' : `${Math.round(r.ageMs / 1000)}s`})${r.restart ? ` restart=${r.restart.outcome} (${r.restart.why})` : ''}${sess}`)
    })
    // first: with a full disk the rest cannot keep its memory
    .finally(() => guardDisk(notifyForces).then((rang) => { if (rang) console.log('[check-heartbeat] disk almost full: the phone was told') }, (err) => { console.error('disk check failed:', (err as Error).name) }))
    // a mail nobody was told about pages from here too: this check needs neither the daemon nor the database
    .finally(async () => { try { adoptUnnoticed(['desktop', 'desktop2', 'desktop3', 'desktop4']) } catch (err) { console.error('backstop scan failed:', (err as Error).message) } })
    // the net under all the others, before them: what it rings for, they need not ring for again
    .finally(() => faultStalled(notifyForces).then((s) => { if (s.length) console.log(`[check-heartbeat] stalled: ${s.map((x) => `${x.via}: ${x.who} on ${x.desk ?? '-'} (${x.leg}, ${x.key.slice(0, 24)})`).join(', ')}`) }, (err) => { console.error('stall push failed:', (err as Error).name, (err as { code?: string }).code ?? '') }))
    .finally(() => faultForces(notifyForces).then((w) => { if (w.length) console.log(`[check-heartbeat] waits on Forces: ${w.map((x) => `${x.kov} ${x.key}`).join(', ')}`) }, (err) => { console.error('waits-on-Forces push failed:', (err as Error).name) }))
    .finally(() => faultUndelivered(notifyForces).then((lost) => { if (lost.length) console.log(`[check-heartbeat] comms fault: ${lost.length} notice(s) undelivered`) }, (err) => { console.error('comms fault push failed:', (err as Error).name) }))
    .finally(() => faultBlocked(notifyForces).then((held) => { if (held.length) console.log(`[check-heartbeat] comms fault: ${held.length} line(s) cannot be typed`) }, (err) => { console.error('blocked line push failed:', (err as Error).name) }))
    .finally(() => checkMirror({ send: notifyForces, daemonAlive: isDaemonAlive(heartbeatPath(), STALE_MAX_AGE_MS) }).then((dead) => { if (dead.length) console.log(`[check-heartbeat] comms fault: no live ntfy stream for ${dead.join(', ')}`) }, (err) => { console.error('ntfy mirror check failed:', (err as Error).name) }))
    .finally(() => faultUnanswerable(notifyForces, { startedAt: readHeartbeat()?.startedAt }).then((lost) => { if (lost.length) console.log(`[check-heartbeat] approval fault: nobody can answer ${lost.join(', ')}`) }, (err) => { console.error('approval fault push failed:', (err as Error).name) }))
    // last: the daemon rings when this stamp grows old (notify/machine.ts)
    .finally(() => { try { stampChecker() } catch (err) { console.error('checker stamp failed:', (err as Error).name) } })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('bion check-heartbeat failed:', err.message)
      process.exit(1)
    })
}
