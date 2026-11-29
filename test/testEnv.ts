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

// Agent state files (src/core/agentState.ts) go to a throwaway dir, never the real .bion/state/.
if (!process.env.BION_STATE_DIR) process.env.BION_STATE_DIR = mkdtempSync(join(tmpdir(), 'bion-state-'))
