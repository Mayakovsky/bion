import { config } from 'dotenv'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { repoPath } from '../src/paths.js'

// Must load before anything imports src/env.js: src/env.ts's own `config({ path: resolveEnvPath() })`
// runs at module-import time and does NOT override already-set vars, so loading .env.test here
// first (override: true) makes it win deterministically over .env.local — no race.
// Imports only src/paths.js, which has no env.js side effect, so importing this file
// itself never triggers env.ts's load early.
config({ path: repoPath('.env.test'), override: true })

// A suite run from an agent's own session must not act as that agent: BION_AGENT outranks the agent a hook test names, and the
// others decide whether hooks act at all (src/cli/hookInput.ts).
for (const k of ['BION_AGENT', 'BION_WAKE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID']) delete process.env[k]

// Agent state files (src/core/agentState.ts) go to a throwaway dir, never the real .bion/state/.
if (!process.env.BION_STATE_DIR) process.env.BION_STATE_DIR = mkdtempSync(join(tmpdir(), 'bion-state-'))

// Mail goes to a throwaway root too, so a test that routes without an explicit mailRoot never writes into the live
// .bion/mail/ (and never records a live path in the test DB's outbox for a later repair to re-create; R2 §D.2).
if (!process.env.BION_MAIL_ROOT) process.env.BION_MAIL_ROOT = mkdtempSync(join(tmpdir(), 'bion-mail-'))
if (!process.env.BION_WAKE_DIR) process.env.BION_WAKE_DIR = mkdtempSync(join(tmpdir(), 'bion-wake-'))
