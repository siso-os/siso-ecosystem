// secret-patterns: the generic (assigned high-entropy literal) rule fires on a random-looking value and stays quiet on a
// low-entropy one. A2 of re-audit #2 raised the entropy floor from 3.5 to 4.6 and no test failed; these pin the floor
// from both sides with values whose entropy the test measures before using them.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { entropy, findSecrets, redact } from './secret-patterns.ts'

const assigned = (v: string): string => `const apiKey = "${v}"\n`
const generic = (v: string): string[] => findSecrets(assigned(v)).filter((h) => h.id === 'assigned-secret').map((h) => h.match)

test('A2 boundary: a 24-character value at entropy ~3.9 is a finding; one at ~3.4 is not', () => {
  const mid = 'a1b2c3d4e5f6g7h8a1b2c3d4' // 16 symbols, 8 of them twice
  const low = 'aaaabbbbccccdddd1234abcd'
  assert.ok(entropy(mid) > 3.6 && entropy(mid) < 4.4, `mid entropy ${entropy(mid)}`)
  assert.ok(entropy(low) < 3.5, `low entropy ${entropy(low)}`)
  assert.deepEqual(generic(mid), [mid])
  assert.deepEqual(generic(low), [])
})

test('the generic rule needs a digit, a letter, 20+ characters and no placeholder', () => {
  const high = 'Zq8vN3kP1xR7tY2wM5bC9dF4'
  assert.ok(entropy(high) > 4.4)
  assert.deepEqual(generic(high), [high])
  assert.deepEqual(generic('ZqvNkPxRtYwMbCdFgHjLsAeU'), [], 'no digit')
  assert.deepEqual(generic('Zq8vN3kP1xR7tY2wM5b'), [], '19 characters')
  assert.deepEqual(generic('your-api-key-goes-here-1234'), [], 'placeholder')
  assert.equal(redact(high), 'Zq8v…(24 chars)')
})
