import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { repoPath } from '../paths.js'

// The transcript of every full wake (Forces, 21 Dec 2026): `.bion/wake/<agent>-<time>.log`, kept. One JSON object per line, as the
// CLI's stream-json output prints them, after one header line of ours. The daemon judges a finished wake by its last `result`
// line; the consoles (cli/watch.ts) only read it, so closing one never touches a round.

export const wakeLogDir = (): string => process.env.BION_WAKE_DIR ?? repoPath('.bion', 'wake')

export interface WakeLogLine {
  type?: string
  [k: string]: any
}

export function parseLine(line: string): WakeLogLine | null {
  if (!line.startsWith('{')) return null
  try {
    return JSON.parse(line) as WakeLogLine
  } catch {
    return null
  }
}

/** The CLI's closing `result` object, or null when the round has not ended (or was cut off). */
export function lastResult(text: string): WakeLogLine | null {
  for (const l of text.split(/\r?\n/).reverse()) {
    const o = l.includes('"result"') ? parseLine(l) : null
    if (o?.type === 'result') return o
  }
  return null
}

/** Only what the CLI itself printed (errors before or outside the stream): the transcript quotes files and mail, which may say anything. */
export function plainText(text: string): string {
  return text.split(/\r?\n/).filter((l) => !l.startsWith('{')).join('\n')
}

export function headerLine(agent: string, task: string | null, startedAt: string): string {
  return JSON.stringify({ type: 'bion', agent, task, startedAt }) + '\n'
}

/** The newest transcript of `agent`, or null. The time in the name sorts. */
export function newestLog(agent: string, dir = wakeLogDir()): string | null {
  if (!existsSync(dir)) return null
  const f = readdirSync(dir).filter((n) => n.startsWith(`${agent}-`) && n.endsWith('.log')).sort().at(-1)
  return f ? join(dir, f) : null
}

const TAIL_BYTES = 512 * 1024

/** The result of the transcript at `path`. Reads only its end: a viewer asks every second, and a long round is many megabytes. */
export function readResult(path: string): WakeLogLine | null {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES))
    const n = readSync(fd, buf, 0, buf.length, size - buf.length)
    return lastResult(buf.subarray(0, n).toString('utf8'))
  } finally {
    closeSync(fd)
  }
}

/** Follows a growing file: each call returns the complete lines added since the last. A line still being written waits. */
export class LineTail {
  private pos = 0
  private rest: Buffer = Buffer.alloc(0)
  constructor(readonly path: string) {}
  read(): string[] {
    let fd: number
    try { fd = openSync(this.path, 'r') } catch { return [] }
    try {
      const buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - this.pos))
      const n = buf.length ? readSync(fd, buf, 0, buf.length, this.pos) : 0
      this.pos += n
      const all = Buffer.concat([this.rest, buf.subarray(0, n)])
      const end = all.lastIndexOf(10) + 1
      this.rest = all.subarray(end) // bytes, so a character split between two reads stays whole
      return all.subarray(0, end).toString('utf8').split(/\r?\n/).filter(Boolean)
    } finally {
      closeSync(fd)
    }
  }
}
