import { config } from 'dotenv'
import { repoPath } from './paths.js'

// The daemon's own settings (.env.local: its database login, the phone topic, the modes). The daemon and the heartbeat check import
// this FIRST, before anything that loads env.ts, so these values win over the session login there. Nothing else may import it.
// Every name in .env.local starts with BION_: wakeEnv (daemon/wake.ts) keeps those out of the sessions the daemon starts.
config({ path: repoPath('.env.local') })
