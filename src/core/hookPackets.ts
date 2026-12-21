import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parse } from '../comms/protocol.js'
import { listBox } from '../mailbox/mailbox.js'
import { readState, stateDir } from './agentState.js'

// Comms hardening (Desktop, 8 Dec 2026, BION-COMMS-HARDENING-KOV-directive.md): what the hooks need to speak for an agent
// without the model in the loop: whom it reports to, a short note from its last words, the unread summary injected at a
// session or prompt start, and a guard so one waiting prompt is reported once.

/** The Desktop identity an implementer reports to: kov2 pairs with desktop2 (FX Lab), kov3 with desktop3 (Northing), kov4 with desktop4 (Emote Design Suite), every other agent with desktop. */
export function deskFor(agent: string): string {
  if (agent === 'kov2') return 'desktop2'
  if (agent === 'kov3') return 'desktop3'
  if (agent === 'kov4') return 'desktop4'
  return 'desktop'
}

/** One line of at most `words` words: markdown marks and line breaks removed. */
export function shortNote(text: string, words = 20): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](link) -> text
        .replace(/\*\*|__|`/g, '') // bold and code marks
        .replace(/(^|\s)[*_]([^\s*_][^*_]*?)[*_](?=\s|$|[.,;:!?)])/g, '$1$2') // *emphasis* around words (a_b inside a word stays)
        .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|#+\s*|>\s*)/, '') // list marker, heading, quote
        .replace(/\s*\|\s*/g, ' ') // table pipes
        .trim(),
    )
    .filter((l) => l && !/^[-=]{3,}$/.test(l))
  const last = lines.at(-1) ?? ''
  return last.split(/\s+/).filter(Boolean).slice(0, words).join(' ')
}

/** A field value on one line, at most `max` characters. */
export function fieldValue(text: string, max = 120): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max)
}

/** The text of the agent's last assistant message: the Stop hook's `last_assistant_message` when Claude Code sends it,
 *  otherwise the last assistant text block in the session transcript (its tail is enough). */
export function lastAssistantText(hook: Record<string, unknown>, tailBytes = 256 * 1024): string {
  const direct = hook.last_assistant_message
  if (typeof direct === 'string' && direct.trim()) return direct
  const tp = hook.transcript_path
  if (typeof tp !== 'string' || !existsSync(tp)) return ''
  let text = ''
  try {
    const size = statSync(tp).size
    const start = Math.max(0, size - tailBytes)
    const fd = openSync(tp, 'r')
    try {
      const buf = Buffer.alloc(size - start)
      readSync(fd, buf, 0, buf.length, start)
      text = buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!.trim()
    if (!l.startsWith('{')) continue
    try {
      const j = JSON.parse(l) as { type?: string; message?: { content?: unknown } }
      if (j.type !== 'assistant') continue
      const c = j.message?.content
      if (typeof c === 'string' && c.trim()) return c
      if (Array.isArray(c)) {
        const t = c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text as string).join('\n')
        if (t.trim()) return t
      }
    } catch {
      /* a line cut by the tail window */
    }
  }
  return ''
}

/** The unread packets of `agent` as one line each: id, intent, note (nothing is consumed). */
export function unreadLines(agent: string, mailRoot?: string): string[] {
  return listBox(agent, 'unread', mailRoot).map((p) => {
    const id = basename(p, '.md')
    try {
      const m = parse(readFileSync(p, 'utf8'))
      return `${id.slice(0, 8)} ${m.intent}${m.note ? `: ${m.note}` : ''}`
    } catch {
      return `${id.slice(0, 8)} (unreadable)`
    }
  })
}

/** The context a SessionStart or UserPromptSubmit hook injects when mail is waiting, or null when there is none. */
export function unreadInjection(agent: string, mailRoot?: string): string | null {
  const lines = unreadLines(agent, mailRoot)
  if (!lines.length) return null
  return (
    `Bion: ${lines.length} unread packet${lines.length === 1 ? '' : 's'} for ${agent}: ${lines.join(' | ')}. ` +
    `Poll and act before anything else: bion mail poll --as ${agent}`
  )
}

/** The fields every hook-sent status packet carries: the agent's current task and state. */
export function statusFields(agent: string, root?: string): Record<string, string> {
  const st = readState(agent, root)
  return { task: st?.current_task?.id ?? 'none', state: st?.state ?? 'unknown' }
}

/** True the first time a given waiting prompt is seen within `windowMs` (a Notification hook can fire repeatedly for one prompt). */
export function firstNotice(agent: string, key: string, windowMs = 120_000, root?: string, now = Date.now()): boolean {
  const p = join(stateDir(root), `${agent}.notice.json`)
  let last: { key?: string; at?: number } = {}
  try {
    last = JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    /* none yet */
  }
  if (last.key === key && typeof last.at === 'number' && now - last.at < windowMs) return false
  try {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify({ key, at: now }), 'utf8')
  } catch {
    /* a missed guard only means a repeated packet */
  }
  return true
}
