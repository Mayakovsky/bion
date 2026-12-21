import { describe, it, expect } from 'vitest'
import { config } from 'dotenv'
import { existsSync } from 'node:fs'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveEnvPath, repoRoot, repoPath } from '../src/index.js'

// .env.local must resolve module-relative (repo root), NOT process.cwd() — so the
// Task-Scheduler-launched daemon (cwd ≠ repo) still loads BION_DATABASE_URL + BION_NTFY_URL.
describe('env loading is cwd-independent', () => {
  it('the env files are found at the repo root regardless of cwd, and both daemon vars load', () => {
    const orig = process.cwd()
    const elsewhere = mkdtempSync(join(tmpdir(), 'bion-cwd-'))
    try {
      process.chdir(elsewhere) // simulate Task Scheduler's foreign cwd
      const p = repoPath('.env.local') // the daemon's file (src/daemonEnv.ts)
      expect([p, repoPath('.env.session')]).toContain(resolveEnvPath())
      expect(existsSync(p)).toBe(true)

      // load from that path into a clean object (never touches real process.env)
      const loaded: Record<string, string> = {}
      config({ path: p, processEnv: loaded })
      expect(loaded.BION_DATABASE_URL, 'DB url must load from a foreign cwd').toBeTruthy()
      expect(loaded.BION_NTFY_URL, 'ntfy url must load from a foreign cwd').toBeTruthy()
    } finally {
      process.chdir(orig)
    }
  })

  it('everything but the daemon loads .env.session, and .env.local only until that exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'bion-env-'))
    expect(resolveEnvPath(root)).toBe(join(root, '.env.local'))
    writeFileSync(join(root, '.env.session'), '')
    expect(resolveEnvPath(root)).toBe(join(root, '.env.session'))
  })

  it('repoRoot resolves to the directory that holds package.json', () => {
    expect(existsSync(join(repoRoot(), 'package.json'))).toBe(true)
  })
})
