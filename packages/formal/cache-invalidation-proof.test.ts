// SPDX-License-Identifier: MIT
// Catches: a kept pass that answers for another input, rule or toolchain, a corrupt or a red one that counts, and a cache that midnight wipes.
// cache-invalidation-core/ holds the rule in Rattle; holds.bin is the proved program's answer to every question, and keptPassHolds reads it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { keptPassHolds } from './cores.api.ts'

const CORE = join(import.meta.dirname, 'cache-invalidation-core')
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? (process.platform === 'linux' && process.arch === 'x64' ? join(CORE, 'cache-invalidation-linux-x64') : null)
const A = 'a1'.repeat(32), B = 'b2'.repeat(32), KNOWN = [false, true, undefined]
/** A digest as it was kept and as it is now: the same, another, and three that nobody could take, though they are the same twice. */
const DIGESTS = [[A, A], [A, B], ['', ''], [`${A}0`, `${A}0`], [`0${A}`, `0${A}`]] as const

function proved(program: string, asked: readonly number[]): number[] {
  const { status, stdout } = spawnSync(program, { input: Uint8Array.from(asked), timeout: 20_000 })
  assert.equal(status, 0)
  return [...stdout]
}

test('a kept pass holds when its input, rule and toolchain are the ones of now and it is whole, and in no other case', () => {
  const hold: unknown[] = []
  for (const input of DIGESTS) for (const rule of DIGESTS) for (const toolchain of DIGESTS) for (const corrupt of KNOWN) for (const passed of KNOWN) {
    const kept = { input: input[0], rule: rule[0], toolchain: toolchain[0], corrupt, passed }
    if (keptPassHolds(kept, { input: input[1], rule: rule[1], toolchain: toolchain[1] })) hold.push([input, rule, toolchain, corrupt, passed])
  }
  assert.deepEqual(hold, [[DIGESTS[0], DIGESTS[0], DIGESTS[0], false, true]])
})

test('the day a pass was kept and the day it is asked for change no answer, as the proved program says', () => {
  const table = readFileSync(join(CORE, 'holds.bin')), size = 3 ** 5, days = [0, 1, 2, 3].map((k) => [...table.subarray(k * size, (k + 1) * size)])
  assert.equal(table.length, 4 * size)
  for (const day of days) assert.deepEqual(day, days[0])
  if (PROGRAM !== null) {
    const facts = Array.from({ length: size }, (_, n) => [4, 3, 2, 1, 0].map((k) => Math.floor(n / 3 ** k) % 3))
    for (const [keptOn, today] of [[0, 0], [0, 1], [1, 0], [7, 255], [255, 7]] as const) {
      assert.deepEqual(proved(PROGRAM, facts.flatMap((f) => [keptOn, today, ...f])), days[0], `kept on ${keptOn}, asked on ${today}`)
    }
  }
})
