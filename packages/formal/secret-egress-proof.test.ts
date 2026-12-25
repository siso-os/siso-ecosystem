// SPDX-License-Identifier: MIT
// Catches: an artifact that goes out to the public without the label for it, from under one of the five fences, or with something about it that
// nobody knows. secret-egress-core/ holds the rule in Rattle; egress.bin is the proved program's answer to every question, and mayGrant reads it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { mayGrant } from './cores.api.ts'
import type { Artifact } from './cores.api.ts'

const CORE = join(import.meta.dirname, 'secret-egress-core')
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? (process.platform === 'linux' && process.arch === 'x64' ? join(CORE, 'secret-egress-linux-x64') : null)
const CLEAR: Artifact = { publicOss: true, privateVault: false, complianceFenced: false, liveFrozen: false, secretHit: false, unscanned: false }
/** Every artifact there is: each of the six facts no, yes or not known. */
const ALL = Array.from({ length: 3 ** 6 }, (_, n): Artifact => {
  const fact = (k: number): boolean | undefined => [false, true, undefined][Math.floor(n / 3 ** k) % 3]
  return { publicOss: fact(0), privateVault: fact(1), complianceFenced: fact(2), liveFrozen: fact(3), secretHit: fact(4), unscanned: fact(5) }
})

test('of all 729 artifacts one may leave: labelled for the public, and known to be under none of the five fences', () => {
  for (const grant of ['ALLOW_PUBLIC_CI', 'ALLOW_PUBLIC_EGRESS'] as const) assert.deepEqual(ALL.filter((a) => mayGrant(grant, a)), [CLEAR], grant)
})

test('a grant that there is not, and a fact that is no yes and no no, let nothing out', () => {
  for (const [grant, odd] of [['ALLOW_ALL', {}], ['ALLOW_PUBLIC_CI', { secretHit: 0 }], ['ALLOW_PUBLIC_EGRESS', { publicOss: 'yes' }]] as const) {
    assert.equal(Reflect.apply(mayGrant, null, [grant, { ...CLEAR, ...odd }]), false, grant)
  }
})

test('the kept table is what the proved program says, and it refuses every place and every fact beyond the table', () => {
  const table = readFileSync(join(CORE, 'egress.bin')), clear = [1, 1, 0, 0, 0, 0, 0]
  const asked = Array.from({ length: 3 ** 7 }, (_, n) => clear.map((_fact, k) => Math.floor(n / 3 ** (6 - k)) % 3))
  const beyond = clear.flatMap((_, k) => [3, 7, 128, 255].map((odd) => clear.with(k, odd)))
  assert.equal(table.length, asked.length)
  if (PROGRAM !== null) {
    const { status, stdout } = spawnSync(PROGRAM, { input: Uint8Array.from([...asked, ...beyond].flat()), timeout: 20_000 })
    assert.equal(status, 0)
    assert.deepEqual([...stdout], [...table, ...beyond.map(() => 0)])
  }
})
