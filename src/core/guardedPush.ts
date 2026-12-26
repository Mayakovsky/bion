import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse } from 'dotenv'
import { stateDir } from './agentState.js'

// `bion lane push`: the one push an agent with standing authority may make without asking (Desk directive R20, 26 Dec 2026).
// This repo, main to origin/main, forward only. Every guard is run here, by the push itself, and there is no flag to skip one:
//   main checked out and clean; the whole range scanned for secrets; the whole suite green; Forces's phone told; a line in pushes.log.
// Raw `git push` stays on the rounds' deny-list: with it open, any round could go round these guards.
//
// WHAT THIS DOES NOT STOP: an agent that edits this file. Its change is on main, and in the range the phone line names.

export const PUSH_AGENTS: readonly string[] = ['kov3']
export const PUSH_URL = 'https://github.com/Mayakovsky/bion.git'

const exec = promisify(execFile)
/** Settings that would let the caller bend git or the scanner from outside. */
function cleanEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  for (const k of Object.keys(e)) if (/^(GITLEAKS_|GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG)|BION_|CLAUDE)/i.test(k)) delete e[k]
  return e
}
async function run(cmd: string, args: string[], cwd: string, timeout = 60_000): Promise<string> {
  const { stdout } = await exec(cmd, args, { cwd, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 1 << 28, env: cleanEnv() })
  return stdout.trim()
}

export interface GuardedPushOptions {
  agent: string
  /** The session that asked. */
  by: string
  /** The directive it is pushed under. */
  directive: string
  repo: string
  /** Tells Forces's phone. Throws when the line is not at least safely queued. */
  tell: (title: string, message: string, key: string) => Promise<void>
  /** Every guard, but no push and no phone line. */
  check?: boolean
  root?: string
  /** Tests replace these. */
  url?: string
  suite?: (repo: string) => Promise<void>
  scan?: (repo: string, range: string) => Promise<void>
}

/** The secrets of this PC, by value: gitleaks knows shapes, not that some plain word is our phone topic. */
export function localSecrets(repo: string): string[] {
  const out = new Set<string>()
  for (const f of ['.env.local', '.env.session', '.env.owner', '.env.test']) {
    if (!existsSync(join(repo, f))) continue
    for (const [k, v] of Object.entries(parse(readFileSync(join(repo, f))))) {
      if (/TOKEN|KEY|SECRET|PASS|NTFY/.test(k)) { out.add(v); out.add(v.replace(/\/+$/, '').split('/').at(-1)!) }
      try { const p = new URL(v).password; if (p) { out.add(p); out.add(decodeURIComponent(p)) } } catch { /* not an address */ }
    }
  }
  return [...out].filter((s) => s.length >= 12)
}

const readIf = (p: string): string => (existsSync(p) ? readFileSync(p, 'utf8') : '')

/** Throws on any hit, and on anything that keeps the scan from being whole. Never repeats what it found. */
export async function scanRange(repo: string, range: string): Promise<void> {
  const sha = range.split('..')[1]!
  const files = (await run('git', ['ls-tree', '-r', '--name-only', sha], repo)).split(/\r?\n/), hides = /(^|\/)\.gitleaks(\.toml|ignore)$/
  if (files.some((f) => hides.test(f)) || ['.gitleaks.toml', '.gitleaksignore'].some((f) => existsSync(join(repo, f)))) throw new Error('the repo holds a gitleaks file that can hide things from the scan')
  // gitleaks reads git's diff, and an attribute can empty that
  const attributes = [readIf(join(repo, '.git', 'info', 'attributes'))]
  for (const f of files.filter((x) => /(^|\/)\.gitattributes$/.test(x))) attributes.push(await run('git', ['show', `${sha}:${f}`], repo), readIf(join(repo, f)))
  if (attributes.some((a) => /(^|\s)(-diff|!diff|diff=\S+|binary)(\s|$)/m.test(a))) throw new Error('a git attribute can hide things from the scan')
  const text = await run('git', ['log', '-p', '-m', '--text', '--no-ext-diff', '--no-textconv', '--format=%H %an %ae%n%B', range], repo, 5 * 60_000)
  if (localSecrets(repo).some((s) => text.includes(s))) throw new Error('a secret of this PC (a value from an .env file) is in the range')
  const dir = mkdtempSync(join(tmpdir(), 'bion-scan-'))
  try {
    const config = join(dir, 'default.toml')
    writeFileSync(config, '[extend]\nuseDefault = true\n')
    await run('gitleaks', ['git', '--redact', '--no-banner', '--ignore-gitleaks-allow', '--config', config, '--gitleaks-ignore-path', dir, '--log-opts', `-m ${range}`, repo], repo, 10 * 60_000)
  } catch (err) {
    const e = err as { code?: unknown }
    throw new Error(e.code === 1 ? 'gitleaks found something that looks like a secret' : `gitleaks did not run (${String(e.code ?? 'stopped')})`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function runSuite(repo: string): Promise<void> {
  try { await run(process.execPath, [join(repo, 'node_modules', 'vitest', 'vitest.mjs'), 'run'], repo, 30 * 60_000) } catch { throw new Error('the test suite is not green') }
}

/** Runs the guards, then the push. Throws, with nothing pushed, when a guard says no. */
export async function guardedPush(o: GuardedPushOptions): Promise<string> {
  const { repo } = o, url = o.url ?? PUSH_URL
  const git = (...a: string[]): Promise<string> => run('git', a, repo, 5 * 60_000)
  const log = (what: string): void => {
    mkdirSync(stateDir(o.root), { recursive: true })
    appendFileSync(join(stateDir(o.root), 'pushes.log'), `${new Date().toISOString()} ${o.by} directive=${o.directive.replace(/\s+/g, '_')} ${what}\n`, 'utf8')
  }
  let range = ''
  try {
    if (!PUSH_AGENTS.includes(o.agent)) throw new Error(`${o.agent} has no standing push authority; ask with: bion lane ask ${o.agent}`)
    if (!o.directive.trim()) throw new Error('--directive is required')
    /** The commit main is at, when that is exactly what lies in the folder. */
    const settled = async (): Promise<string> => {
      if ((await git('rev-parse', '--abbrev-ref', 'HEAD')) !== 'main') throw new Error('main is not checked out')
      if (await git('status', '--porcelain')) throw new Error('the working tree is not clean')
      return git('rev-parse', 'refs/heads/main')
    }
    const sha = await settled()
    const urls = (await git('remote', 'get-url', '--push', '--all', 'origin')).split(/\r?\n/)
    if (urls.length !== 1 || urls[0] !== url) throw new Error('origin is not the Bion repository')
    const old = (await git('ls-remote', 'origin', 'refs/heads/main')).split(/\s/)[0]
    if (!old) throw new Error('origin has no main')
    if (old === sha) return 'Nothing to push: origin/main already has this commit.'
    await git('merge-base', '--is-ancestor', old, sha).catch(() => { throw new Error('main does not build on origin/main') })
    range = `${old}..${sha}`
    const shown = `${old.slice(0, 7)}..${sha.slice(0, 7)}`, n = await git('rev-list', '--count', range)
    await (o.scan ?? scanRange)(repo, range)
    await (o.suite ?? runSuite)(repo)
    if ((await settled()) !== sha) throw new Error('main moved while the guards ran')
    if (o.check) { log(`check passed ${range}`); return `All guards pass for ${shown}, ${n} commits. Nothing was pushed (--check).` }
    // told first: a push nobody can be told about does not happen
    await o.tell('Bion push', `${o.agent} pushes repo bion, ${shown} (${n} commits), to origin/main. Scan clean, tests green.`, `push:${range}:${Date.now()}`)
    log(`pushing ${range}, ${n} commits`)
    try {
      await git('push', '--no-follow-tags', 'origin', `${sha}:refs/heads/main`)
      if ((await git('ls-remote', 'origin', 'refs/heads/main')).split(/\s/)[0] !== sha) throw new Error('origin/main is not at the pushed commit')
    } catch (err) {
      await o.tell('Bion push FAILED', `${shown} of repo bion did not go up as announced.`, `push-failed:${range}:${Date.now()}`).catch(() => {})
      throw err
    }
    log(`pushed ${range}`)
    return `Pushed ${shown} to origin/main, ${n} commits; checked on the remote.`
  } catch (err) {
    log(`REFUSED or failed ${range || '(no range)'}: ${(err as Error).message.split('\n')[0]}`)
    throw err
  }
}
