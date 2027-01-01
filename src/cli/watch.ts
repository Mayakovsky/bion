import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { isAsleep, readState, unreadCount } from '../core/agentState.js'
import { LineTail, newestLog, parseLine, readResult, wakeLogDir, type WakeLogLine } from '../core/wakeLog.js'
import { liveWakeRun, readWakeRecord } from '../core/wakeRecord.js'

// `bion watch <agent> [--once]`: a console per Kov (Forces, 21 Dec 2026). The daemon opens it for a round and it closes 5 minutes after it (--once); without --once it stands. It shows the agent's daemon-launched rounds as they run
// and an idle banner between them. It only reads files: closing it, or restarting the daemon, changes nothing for either side.
// scripts/install-consoles.ps1 sets them up.

const C = { dim: '\x1b[90m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m', off: '\x1b[0m' }

/** Text from a transcript, safe to print: no escape sequences or control characters that could drive the console. */
export function clean(s: unknown): string {
  return String(s ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const time = (at: string | Date): string => new Date(at).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
const mins = (ms: number): string => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`)
const oneLine = (s: unknown): string => clip(clean(s).replace(/\s+/g, ' '), 160)

function toolText(input: Record<string, unknown> = {}): string {
  const what = input.description ?? input.file_path ?? input.pattern ?? input.command ?? input.prompt ?? JSON.stringify(input)
  return oneLine(what) + (input.description && input.command ? `  ${C.dim}${oneLine(input.command)}${C.off}` : '')
}

/** One transcript line as console text; '' for what is not worth a line. */
export function render(line: string): string {
  const o = parseLine(line)
  if (!o) return `${C.yellow}${clean(line)}${C.off}\n`
  if (o.type === 'bion') return `\n${C.bold}${C.green}=== Round started ${time(o.startedAt)}${o.task ? `, task ${clean(o.task)}` : ''} ===${C.off}\n`
  const content = o.message?.content
  let out = ''
  for (const b of Array.isArray(content) ? content : []) { // a plain string is the wake prompt
    if (b.type === 'text' && o.type === 'assistant' && b.text?.trim()) out += `\n${clean(b.text).trim()}\n`
    else if (b.type === 'tool_use') out += `${C.cyan}> ${clean(b.name)}${C.off} ${toolText(b.input)}\n`
    else if (b.type === 'tool_result') {
      const t = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c: any) => c.text ?? '').join('\n')
      const lines = clean(t).split('\n').filter((l) => l.trim())
      const show = lines.slice(0, b.is_error ? 6 : 3).map((l) => `    ${clip(l, 160)}`)
      if (lines.length > show.length) show.push(`    … ${lines.length - show.length} more lines`)
      if (show.length) out += `${b.is_error ? C.red : C.dim}${show.join('\n')}${C.off}\n`
    }
  }
  return out
}

export function outcome(r: WakeLogLine | null): string {
  if (!r) return 'cut off before it finished'
  const cost = typeof r.total_cost_usd === 'number' ? `, $${r.total_cost_usd.toFixed(2)} at list price` : ''
  return `${r.is_error ? 'FAILED' : 'finished'} after ${mins(Number(r.duration_ms) || 0)}, ${r.num_turns ?? '?'} turns${cost}`
}

export interface View {
  running: boolean
  /** What the window says while idle; printed again only when it changes. */
  banner: string
  log: string | null
}
export interface ViewOptions {
  dir?: string
  stateRoot?: string
  mailRoot?: string
}

/** Where the agent stands now, from the files the daemon and the hooks keep. */
export function view(agent: string, opts: ViewOptions = {}): View {
  const log = newestLog(agent, opts.dir ?? wakeLogDir())
  const result = log ? readResult(log) : null
  const run = liveWakeRun(agent, opts.stateRoot)
  if (run && !(run.log === log && result)) return { running: true, banner: '', log: run.log ?? log }
  const rec = readWakeRecord(agent, opts.stateRoot)
  const unread = unreadCount(agent, opts.mailRoot)
  const why = isAsleep(agent, opts.stateRoot) ? 'asleep (sleep flag set)'
    : rec.fail ? `last wake failed: ${rec.fail.why}; next try ${time(rec.fail.until)}`
    : readState(agent, opts.stateRoot)?.state === 'working' && !run ? 'working in its own terminal (not shown here)'
    : rec.hold && unread ? `${unread} unread mail on hold, needs a person: ${rec.hold.why}`
    : unread ? `${unread} unread mail, waiting for the daemon to start a round`
    : 'waiting for mail'
  const last = log ? `Last round: ${time(startOf(log))}, ${outcome(result)}` : 'No round recorded yet'
  return { running: false, banner: `${last}\nNow: ${clean(why)}`, log }
}

/** `<agent>-2026-12-21T17-25-43-230Z.log`: its time. */
function startOf(log: string): Date {
  const m = /-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)[^\\/]*$/.exec(log)
  return m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : new Date(0)
}

export function banner(agent: string, text: string): string {
  const bar = '-'.repeat(64)
  return `\n${C.yellow}${bar}\n${agent.toUpperCase()} IDLE\n${text}\n${bar}${C.off}\n`
}

const cap = (a: string): string => a[0]!.toUpperCase() + a.slice(1)

/** The viewer: each tick prints what is new and says whether a round is running. */
export function watch(agent: string, out: (s: string) => void = (s) => void process.stdout.write(s), opts: ViewOptions = {}): { tick: () => boolean } {
  let tail: LineTail | null = null
  let shown = ''
  let title = ''
  const setTitle = (t: string): void => { if (t !== title) { title = t; out(`\x1b]0;${t}\x07`) } }
  const drain = (): void => { for (const l of tail?.read() ?? []) out(render(l)) }
  return {
    tick: () => {
      const v = view(agent, opts)
      drain() // also what a round wrote just before it ended
      if (v.log && v.log !== tail?.path) {
        const openedIdle = !tail && !v.running
        tail = new LineTail(v.log)
        if (openedIdle) tail.read() // an old round: the banner sums it up
        else drain() // a new round, also one that began and ended between two looks
      }
      if (v.running) shown = ''
      else if (v.banner !== shown) { shown = v.banner; out(banner(agent, v.banner)) }
      setTitle(`${cap(agent)}: ${v.running ? 'working' : 'idle'}`)
      return v.running
    },
  }
}

/** How long a round's window stays open after the round, to read its end: one rule for every Kov (Forces, 1 Jan 2027). */
export const LINGER_MS = 5 * 60_000

/** --once: true when the window should close: `lingerMs` after its round ended, or `waitMs` after opening if none began. */
export function onceClock(lingerMs = LINGER_MS, waitMs = 60_000): (running: boolean, now: number) => boolean {
  let from: number | null = null
  let ran = false
  return (running, now) => {
    if (running) { ran = true; from = null; return false } // also a next round that begins while the window lingers
    from ??= now
    return now - from >= (ran ? lingerMs : waitMs)
  }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const agent = process.argv[2] ?? ''
  if (!/^kov\d*$/.test(agent)) {
    console.error('usage: bion watch <kov|kov2|kov3|kov4> [--once]')
    process.exit(1)
  }
  const w = watch(agent)
  const over = process.argv.includes('--once') ? onceClock() : () => false
  process.stdout.write(`${C.dim}${cap(agent)}'s rounds, live. View only: closing this window does not stop a round. Reopen: bion watch ${agent}${C.off}\n`)
  const tick = (): void => {
    try { if (over(w.tick(), Date.now())) process.exit(0) } catch (err) { process.stdout.write(`${C.red}viewer: ${(err as Error).message}${C.off}\n`) }
  }
  tick()
  setInterval(tick, 1000)
}
