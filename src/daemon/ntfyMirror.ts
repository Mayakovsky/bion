import '../daemonEnv.js' // first: the phone topics are in the daemon's file
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '../core/agentState.js'
import { pidAlive } from '../core/wakeRecord.js'
import { closePool, pool } from '../db/pool.js'
import { repoPath } from '../paths.js'
import { mirrorDir, mirrorTopics, pagesInCheckLog, poll, pushesInLog, readStatus, reconstruct, TopicStore, type SentPush } from '../notify/mirror.js'

// By hand, while no daemon is mirroring (the daemon does the first part by itself at every start):
//   tsx src/daemon/ntfyMirror.ts                           take over everything each server still holds, and say what it says about keeping it
//   tsx src/daemon/ntfyMirror.ts --history <YYYY-MM-DD>    also rebuild the `bion` topic from that day on, from the push log, the checker's log and the outbox

async function retention(url: string, token?: string): Promise<string> {
  try {
    const r = await fetch(new URL('/v1/account', url), { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(15_000) })
    const s = ((await r.json()) as { limits?: { messages_expiry_duration?: number } }).limits?.messages_expiry_duration
    return s ? `the server keeps messages ${s / 3600} h` : `the server does not say how long it keeps messages (${r.status})`
  } catch (err) { return `retention not read (${(err as Error).name})` }
}

async function main(): Promise<number> {
  const s = readStatus()
  if (s && pidAlive(s.pid) && Date.now() - Date.parse(s.at) < 3 * 60_000) { console.error(`mirror: the daemon (pid ${s.pid}) is mirroring; stop it first`); return 1 }
  const { topics, bad } = mirrorTopics(process.env)
  for (const b of bad) console.error(`mirror: ${b} is not a usable topic line, or its label is taken`)
  let failed = bad.length
  for (const t of topics) {
    try { console.log(`${t.label}: ${await poll(t, new TopicStore(mirrorDir(), t), AbortSignal.timeout(60_000), fetch, 'all')} new messages; ${await retention(t.url, t.token)}`) }
    catch (err) { failed++; console.error(`${t.label}: poll failed (${(err as Error).name})`) }
  }
  const i = process.argv.indexOf('--history')
  if (i > 0) {
    const from = process.argv[i + 1] ?? '', own = topics.find((t) => t.label === 'bion')
    if (!/^\d{4}-\d\d-\d\d$/.test(from) || !own) { console.error('mirror: --history needs a day, YYYY-MM-DD, and BION_NTFY_URL'); return 2 }
    const rows = await pool().query<{ payload: { title: string; message: string; priority?: number; tags?: string[] }; done_at: Date }>(`SELECT payload, done_at FROM outbox WHERE kind = 'notify' AND status = 'done' AND done_at >= $1 ORDER BY done_at`, [from])
    const sent: SentPush[] = rows.rows.map(({ payload: p, done_at }) => ({ title: p.title, message: p.message, priority: p.priority ?? 3, tags: p.tags ?? [], at: done_at.toISOString() }))
    const log = [...pushesInLog(readFileSync(join(stateDir(), 'live-notify.log'), 'utf8')), ...pagesInCheckLog(readFileSync(repoPath('.bion', 'daemon', 'heartbeat-check.log'), 'utf8'))]
    console.log(`bion: ${reconstruct(own, log, sent, from)} messages rebuilt since ${from}`)
  }
  return failed ? 1 : 0
}

main().finally(closePool).then((c) => process.exit(c), (err) => { console.error('mirror:', (err as Error).name); process.exit(1) })
