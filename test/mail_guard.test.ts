import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { repoPath } from '../src/index.js'

// §7.3 send discipline: the PreToolUse hook refuses hand-written packets under .bion\mail\.

function guard(filePath: string): { status: number | null; stderr: string } {
  const r = spawnSync(process.execPath, [repoPath('scripts', 'hooks', 'mail-guard.mjs')], {
    input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: filePath, content: 'x' } }),
    encoding: 'utf8',
  })
  return { status: r.status, stderr: r.stderr }
}

describe('mail guard hook', () => {
  it('refuses a Write into a Bion mailbox (Windows and POSIX paths) with exit 2', () => {
    for (const p of [
      String.raw`C:\Users\kidco\dev\bion\repo\.bion\mail\desktop\emanate\unread\x.md`,
      '/c/Users/kidco/dev/bion/repo/.bion/mail/kov/unread/y.md',
    ]) {
      const r = guard(p)
      expect(r.status).toBe(2)
      expect(r.stderr).toMatch(/bion mail send/)
    }
  })

  it('allows everything else, including look-alike names', () => {
    expect(guard(String.raw`C:\Users\kidco\dev\emanate\docs\notes.md`).status).toBe(0)
    expect(guard(String.raw`C:\x\not.bion\mail\a.md`).status).toBe(0)
    expect(guard('').status).toBe(0)
  })
})
