// An empty trace compares nothing, so it is not ok (row ports-04: a vacuous green is red).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shadowDiff } from './diff.ts'

test('shadowDiff of an empty trace is not ok and says nothing was compared', () => {
  const r = shadowDiff([])
  assert.equal(r.ok, false)
  assert.equal(r.findings[0]?.kind, 'empty')
  assert.match(r.findings[0]?.detail ?? '', /nothing was compared.*a vacuous green is red/)
})
