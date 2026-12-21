import { config, parse } from 'dotenv'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { repoPath, repoRoot } from './paths.js'

// Three logins, three files at the repo root (scripts/logins.sh writes them; R9, 21 Dec 2026):
//   .env.session  bion_session: every CLI verb, hook and mail server. What an agent session can reach.
//   .env.local    bion_rw, the phone topic and the modes: the daemon and the heartbeat check only (daemonEnv.ts).
//   .env.owner    bion_owner: migrations and the ratify scripts only; never put in any process's environment.

/** Absolute path of the env file, relative to the repo root (NOT process.cwd()). Before logins.sh has run there is only .env.local. */
export function resolveEnvPath(root = repoPath()): string {
  const session = join(root, '.env.session')
  return existsSync(session) ? session : join(root, '.env.local')
}

// Loaded module-relative so it loads identically from any cwd.
// Real env vars, if already set, take precedence (dotenv does not override by default).
config({ path: resolveEnvPath() })

function required(name: string): string {
  const v = process.env[name]
  if (!v || v.trim() === '') {
    throw new Error(`Missing required env var ${name} (see .env.example / .env.local)`)
  }
  return v
}

export interface ParsedDbUrl {
  host: string
  port: string
  database: string
  user: string
}

/** Parse a postgres URL into its addressable parts (no password exposed). */
export function parseDbUrl(url: string): ParsedDbUrl {
  const u = new URL(url)
  return {
    host: u.hostname,
    port: u.port || '5432',
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    user: decodeURIComponent(u.username),
  }
}

export const env = {
  /** Runtime connection: bion_rw in the daemon, bion_session everywhere else. */
  get databaseUrl(): string {
    return required('BION_DATABASE_URL')
  },
  /** True on the session login: no phone topic here, so a push is queued for the daemon to send. */
  get onSessionLogin(): boolean {
    return !!process.env.BION_DATABASE_URL && parseDbUrl(process.env.BION_DATABASE_URL).user === 'bion_session'
  },
  /** Migration/owner connection — bion_owner. Read from its file when asked for, so it never sits in process.env. */
  get migrateUrl(): string {
    const file = repoPath('.env.owner')
    return process.env.BION_MIGRATE_URL || (existsSync(file) && parse(readFileSync(file)).BION_MIGRATE_URL) || required('BION_MIGRATE_URL')
  },
  ntfyUrl: process.env.BION_NTFY_URL ?? '',
  ntfyToken: process.env.BION_NTFY_TOKEN ?? '',
  /** Absolute path to the /dev root Bion auto-discovers watched repos under (replaces the old
   *  GREY_REPO_PATH). Default is derived, not hardcoded: repoRoot() is `.../dev/bion/repo`,
   *  so two levels up is `.../dev` — safe-by-default, overridable via BION_DEV_ROOT for tests or a
   *  differently-laid-out machine. */
  get devRoot(): string {
    return process.env.BION_DEV_ROOT || dirname(dirname(repoRoot()))
  },
}
