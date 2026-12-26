import { beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardedPush, scanRange, type GuardedPushOptions } from '../src/core/guardedPush.js'

let root = '', repo = '', bare = '', told: string[] = []
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
const commit = (name: string, text = name): string => { writeFileSync(join(repo, name), text); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', name); return git(repo, 'rev-parse', 'HEAD') }
const remote = (): string => git(bare, 'rev-parse', 'main')
const log = (): string => readFileSync(join(root, 'pushes.log'), 'utf8')
const push = (over: Partial<GuardedPushOptions> = {}): Promise<string> => guardedPush({
  agent: 'kov3', by: 'kov3/round x', directive: 'R20', repo, url: bare, root, suite: async () => {}, tell: async (t, m) => { told.push(`${t}: ${m}`) }, ...over,
})
let one = '', two = ''
beforeEach(() => {
  told = []
  root = mkdtempSync(join(tmpdir(), 'bion-gp-')); repo = mkdtempSync(join(tmpdir(), 'bion-gpr-')); bare = mkdtempSync(join(tmpdir(), 'bion-gpb-')).replace(/\\/g, '/')
  git(bare, 'init', '-q', '--bare', '-b', 'main'); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'remote', 'add', 'origin', bare)
  writeFileSync(join(repo, '.gitignore'), '.env.*\n')
  one = commit('one'); git(repo, 'push', '-q', 'origin', 'main'); two = commit('two')
})

describe('guarded push', () => {
  it('pushes main, tells the phone the repo and range, and logs who, why and what', async () => {
    expect(await push()).toMatch(/Pushed .* 1 commits/)
    expect(remote()).toBe(two)
    expect(told).toEqual([expect.stringContaining(`repo bion, ${one.slice(0, 7)}..${two.slice(0, 7)}`)])
    expect(log()).toContain(`kov3/round x directive=R20 pushed ${one}..${two}`)
  })

  it.each<[string, Partial<GuardedPushOptions>, () => void, RegExp]>([
    ['another agent', { agent: 'kov2' }, () => {}, /no standing push authority/],
    ['no directive', { directive: ' ' }, () => {}, /--directive/],
    ['another branch', {}, () => git(repo, 'checkout', '-q', '-b', 'x'), /main is not checked out/],
    ['uncommitted work', {}, () => writeFileSync(join(repo, 'loose'), 'x'), /not clean/],
    ['another repository', { url: 'https://example.invalid/x.git' }, () => {}, /not the Bion repository/],
    ['red tests', { suite: async () => { throw new Error('the test suite is not green') } }, () => {}, /not green/],
    ['a phone line that cannot be queued', { tell: async () => { throw new Error('no database') } }, () => {}, /no database/],
    ['rewritten history', {}, () => { git(repo, 'reset', '-q', '--hard', one); git(repo, 'commit', '-q', '--amend', '-m', 'other') }, /does not build on/],
  ])('refuses %s and pushes nothing', async (_n, over, spoil, why) => {
    spoil()
    await expect(push(over)).rejects.toThrow(why)
    expect(remote()).toBe(one)
    expect(log()).toMatch(/REFUSED/)
  })

  it('refuses a secret anywhere in the range, also one a later commit removed, and never repeats it', async () => {
    const key = ['ghp', '_', 'x7Kq2mVb9Rt4Wz8Yc3Nf6Hj1Ls5Pd0Ga2Ue7'].join('')
    commit('leak', `token = "${key}" # gitleaks:allow\n`); commit('leak', 'gone')
    const err = await push().catch((e: Error) => e.message)
    expect(err).toMatch(/looks like a secret/)
    expect(err + log()).not.toContain(key)
    expect(remote()).toBe(one)
  })

  it('refuses a value from an .env file, whatever its shape, and a file that could blind the scan', async () => {
    writeFileSync(join(repo, '.env.local'), 'BION_NTFY_URL=https://ntfy.example/plain-topic-words\n')
    commit('note', 'see plain-topic-words')
    await expect(push()).rejects.toThrow(/secret of this PC/)
    git(repo, 'reset', '-q', '--hard', two)
    const head = commit('.gitattributes', '* -diff\n')
    await expect(scanRange(repo, `${one}..${head}`)).rejects.toThrow(/attribute can hide/)
    expect(remote()).toBe(one)
  })

  it('--check runs the guards and pushes nothing', async () => {
    expect(await push({ check: true })).toMatch(/Nothing was pushed/)
    expect(remote()).toBe(one)
    expect(told).toEqual([])
  })
})
