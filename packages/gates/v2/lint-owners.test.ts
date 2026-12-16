// lint-owners on a brownfield file: oxlint reports a suppression comment that suppresses nothing as a diagnostic with
// no rule code. That must not abort the whole gates run; the real findings in the same file must still come through.
//   TZ=UTC node --test packages/gates/v2/lint-owners.test.ts
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { lintOwnersSplit } from './lint-owners.ts'

// The planted suppression is spelled in two halves so this test file does not itself carry one.
const UNUSED_SUPPRESSION = ['// eslint', 'disable-next-line no-debugger'].join('-')

test('a suppression comment that suppresses nothing (no rule code) is skipped, not fatal; real findings still report', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'lint-owners-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  writeFileSync(join(repo, 'legacy.ts'), [
    UNUSED_SUPPRESSION,
    'export const total = 1 + 1;',
    'export function parse(v: any): number { return Number(v); }',
    '',
  ].join('\n'))
  const { v2 } = await lintOwnersSplit(repo, ['legacy.ts'])
  const rules = v2.map((f) => f.rule)
  assert.ok(rules.includes('types/explicit-any'), `the explicit any must still be reported, got ${JSON.stringify(rules)}`)
  assert.ok(v2.every((f) => f.file === 'legacy.ts' && typeof f.rule === 'string' && f.rule.length > 0))
})
