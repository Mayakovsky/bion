import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveAgent, SESSION_AGENTS_FILE } from '../src/cli/hookInput.js'

describe('resolveAgent (hook identity for a second implementer instance)', () => {
  const root = mkdtempSync(join(tmpdir(), 'bion-sess-'))
  writeFileSync(join(root, SESSION_AGENTS_FILE), JSON.stringify({ 'sess-2': 'kov2' }))

  it('keeps the command-line agent when nothing overrides it', () => {
    expect(resolveAgent('kov', { session_id: 'sess-1' }, {}, root)).toBe('kov')
    expect(resolveAgent('kov', {}, {}, root)).toBe('kov')
  })
  it('maps a listed session to its agent', () => {
    expect(resolveAgent('kov', { session_id: 'sess-2' }, {}, root)).toBe('kov2')
  })
  it('BION_AGENT wins over the session map', () => {
    expect(resolveAgent('kov', { session_id: 'sess-2' }, { BION_AGENT: 'kov3' }, root)).toBe('kov3')
  })
  it('falls back to the command-line agent when the map is missing', () => {
    const empty = mkdtempSync(join(tmpdir(), 'bion-sess-'))
    expect(resolveAgent('kov', { session_id: 'sess-2' }, {}, empty)).toBe('kov')
  })
})
