// Golden files for renderers: the exact expected output, one reviewable file each, so a failing diff names the line that moved.
// Rewrite them after an intended change with UPDATE_GOLDEN=1, then read the diff before committing it.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function assertGolden(name: string, actual: string): void {
  const file = join(import.meta.dirname, 'fixtures', 'golden', name)
  if (process.env['UPDATE_GOLDEN'] === '1') writeFileSync(file, actual)
  assert.equal(actual, readFileSync(file, 'utf8'), `${name} differs from its golden file`)
}
