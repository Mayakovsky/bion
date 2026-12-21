import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pollMail, sendMail } from '../src/cli/mail.js'
import { reopenTask } from '../src/cli/task.js'
import { collectStatus } from '../src/cli/status.js'
import { setState } from '../src/core/agentState.js'
import { agentStatusRows } from '../src/core/agentStatusView.js'
import { gate } from '../src/core/gate.js'
import { bindBranch, createTask, listTasks } from '../src/core/tasks.js'
import { wakeEnv } from '../src/daemon/wake.js'
import { drainOutbox } from '../src/db/outbox.js'
import { closePool, pool, query } from '../src/db/pool.js'
import { env } from '../src/env.js'
import { pushForces } from '../src/notify/push.js'
import { deleteTasksAsForces, ratifyAsForces } from './helpers.js'

// R9 (21 Dec 2026): agent sessions run on bion_session, which can do what the CLI does and nothing else, and get no setting of the daemon's.

const daemonUrl = process.env.BION_DATABASE_URL!
const login = async (url: string): Promise<void> => { await closePool(); process.env.BION_DATABASE_URL = url }
const DENIED = { code: '42501' }

describe('the environment of a session the daemon starts', () => {
  it('has no login, phone topic or mode of the daemon; paths and the user\'s own variables stay', () => {
    const daemon = {
      PATH: 'p', APPDATA: 'a', BION_DATABASE_URL: 'x', BION_MIGRATE_URL: 'x', BION_SESSION_URL: 'x', BION_NTFY_URL: 'x', BION_NTFY_TOKEN: 'x',
      BION_AUTO_MODE: 'off', bion_database_url: 'x', BION_SOMETHING_NEW: 'x', BION_STATE_DIR: 's',
    }
    expect(wakeEnv('kov3', daemon, 'full')).toEqual({ PATH: 'p', APPDATA: 'a', BION_STATE_DIR: 's', BION_AGENT: 'kov3', BION_WAKE: 'full' })
    expect(wakeEnv('desktop2', daemon)).toEqual({ PATH: 'p', APPDATA: 'a', BION_STATE_DIR: 's', BION_AGENT: 'desktop2' })
  })

  it('has no secret of the user\'s either: tokens, keys and passwords stay behind, look-alikes and Claude\'s own login pass (ruling ef2c4af3)', () => {
    const user = {
      PATH: 'p', SUPABASE_ACCESS_TOKEN: 'x', GITHUB_TOKEN: 'x', GH_TOKEN: 'x', ANTHROPIC_API_KEY: 'x', OPENAI_APIKEY: 'x', AWS_SECRET_ACCESS_KEY: 'x',
      AWS_ACCESS_KEY: 'x', PGPASSWORD: 'x', DB_PASSWD: 'x', SAM_API_KEY: 'x', GOOGLE_APPLICATION_CREDENTIALS: 'x', SOME_PAT: 'x', claude_code_oauth_token: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'o',
      GIT_ASKPASS: 'g', KEYBOARD_LAYOUT: 'k', TOKENIZERS_PARALLELISM: 't', PASSWORD_HINT_FILE: 'h', PATHEXT: 'e',
    }
    expect(wakeEnv('kov3', user, 'full')).toEqual({
      PATH: 'p', GIT_ASKPASS: 'g', KEYBOARD_LAYOUT: 'k', TOKENIZERS_PARALLELISM: 't', PASSWORD_HINT_FILE: 'h', PATHEXT: 'e', CLAUDE_CODE_OAUTH_TOKEN: 'o', BION_AGENT: 'kov3', BION_WAKE: 'full',
    })
  })
})

describe('bion_session', () => {
  const root = mkdtempSync(join(tmpdir(), 'bion-session-'))
  beforeAll(() => login(process.env.BION_SESSION_URL!))
  afterAll(() => login(daemonUrl))

  it('is the login in use', async () => {
    expect((await query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u).toBe('bion_session')
    expect(env.onSessionLogin).toBe(true)
  })

  it('runs a directive from send to done, with the state, the gate and the status views', async () => {
    const sent = await sendMail({ from: 'desktop3', to: 'kov3', intent: 'directive', refs: [], fields: { n: randomUUID() }, note: 'session login test' }, { mailRoot: root })
    expect(sent.task!.status).toBe('queued')
    const got = await pollMail({ as: 'kov3' }, { mailRoot: root })
    expect(got.consumed.map((c) => c.task?.id)).toContain(sent.task!.id)
    const r = await setState('kov3', 'working', { session: 's-login', turn: true, exec: pool() })
    expect(r.dbError).toBeUndefined()
    await gate('kov3', { session_id: 's-login' }, { exec: pool() })
    const done = await sendMail({ from: 'kov3', to: 'desktop3', intent: 'done', refs: [], fields: { task: sent.task!.id }, note: 'done' }, { mailRoot: root })
    expect(done.closed!.map((t) => [t.id, t.status])).toEqual([[sent.task!.id, 'done']])
    expect((await reopenTask(sent.task!.id)).status).toBe('in_progress')
    expect((await agentStatusRows(pool())).length).toBeGreaterThan(0)
    await collectStatus()
  })

  it('creates and lists tasks, and binds a branch to a ratified one', async () => {
    const id = `t-${randomUUID()}`
    expect((await createTask({ id, title: 'x' })).ratified).toBe(false)
    expect(await bindBranch(id, 'b')).toBeNull()
    await ratifyAsForces(id)
    expect((await bindBranch(id, 'b'))!.branch).toBe('b')
    expect((await listTasks({ status: 'backlog' })).some((t) => t.id === id)).toBe(true)
    await deleteTasksAsForces([id]) // a ratified backlog task left behind is work for the auto-mode tests
  })

  it('queues a phone push and never marks it sent; the daemon sends it', async () => {
    const key = `t:${randomUUID()}`, status = async () => (await query<{ status: string }>(`SELECT status FROM outbox WHERE dedup_key = $1`, [key])).rows[0]!.status
    await pushForces({ title: 't', message: key }, key)
    await drainOutbox() // what a later send in the same session does
    expect(await status()).toBe('pending')
    await login(daemonUrl)
    try {
      const got: string[] = []
      await drainOutbox({ notify: async (i) => { got.push(i.message); return { sent: true, dryRun: false } } })
      expect(got).toContain(key)
      expect(await status()).toBe('done')
    } finally { await login(process.env.BION_SESSION_URL!) }
  })

  it.each([
    [`UPDATE tasks SET ratified = true`], [`UPDATE tasks SET owner = 'kov3'`], [`DELETE FROM tasks`],
    [`UPDATE messages SET summary = ''`], [`DELETE FROM messages`], [`DELETE FROM message_consumptions`], [`DELETE FROM events`],
    [`UPDATE outbox SET payload = '{}'`], [`DELETE FROM outbox`],
    [`SELECT * FROM decisions`], [`SELECT * FROM fdqs`], [`SELECT * FROM invariants`], [`SELECT * FROM agents`], [`SELECT * FROM projects`], [`SELECT * FROM schema_migrations`],
    [`CREATE TABLE x (a int)`],
  ])('may not: %s', async (sql) => {
    await expect(query(sql)).rejects.toMatchObject(DENIED)
  })
})
