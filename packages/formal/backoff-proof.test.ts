// SPDX-License-Identifier: MIT
// Catches: a retry that waits longer than its cap or its curve allows, or for a time that is no number (base 0 once gave NaN from attempt 1024
// on, and a timer takes NaN for no wait). backoff-core/ holds the rule in Rattle, proved for every base and attempt. fullJitter asks backoff.wasm,
// the same source without its promises; here both answer as the proved program does.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { provedCore } from '../contract/bounded.ts'
import { fullJitter } from '../contract/reliability.api.ts'

/** sha256 of the proved program's answers to `ASKED`. Where it runs (Linux x64) it is asked again. */
const PROVED = 'ae8ca2764b780971bfb18af62e23612ff57e24d24736026f7c6d19f55f8e0a64'
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'backoff-core', 'backoff-linux-x64') : null
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT
const BASES = [0, 1, 2, 3, 10, 50, 100, 500, 1000, 65_537, 4_294_967_295], CAPS = [0, 1, 7, 999, 1000, 2000, 8000, 60_000, 4_294_967_295]
const ATTEMPTS = [...Array.from({ length: 36 }, (_, k) => k), 63, 64, 1023, 1024, 1025, 2000], DRAWS = [0, 1, 127, 128, 254, 255]
const ASKED = BASES.flatMap((baseMs) => CAPS.flatMap((capMs) => ATTEMPTS.flatMap((attempt) => DRAWS.map((draw) => ({ baseMs, capMs, attempt, draw })))))

const QUESTION = Buffer.alloc(ASKED.length * 13)
for (const [k, q] of ASKED.entries()) {
  QUESTION.writeUIntLE(q.baseMs, k * 13, 5); QUESTION.writeUIntLE(q.capMs, k * 13 + 5, 5)
  QUESTION.writeUInt16LE(q.attempt, k * 13 + 10); QUESTION.writeUInt8(q.draw, k * 13 + 12)
}
const sha = (all: Uint8Array | string): string => createHash('sha256').update(all).digest('hex')
/** The waits: the last 5 of the 10 bytes of each answer. */
function waits(said: Uint8Array): number[] {
  const bytes = Buffer.from(said)
  return ASKED.map((_, k) => bytes.readUIntLE(k * 10 + 5, 5))
}
const file = provedCore(() => readFileSync(join(import.meta.dirname, 'backoff-core', 'backoff.wasm')))
function proved(program: string): Uint8Array {
  const { status, stdout } = spawnSync(program, { input: QUESTION, maxBuffer: 1 << 26, timeout: 20_000 })
  assert.equal(status, 0)
  return new Uint8Array(stdout)
}

test('a retry waits as long as the proved program says, at every base, cap and attempt', () => {
  const ours = file(QUESTION), told = waits(ours)
  if (PROGRAM !== null) assert.equal(sha(proved(PROGRAM)), sha(ours)) // the bytes themselves: Node's list of what differs takes 4 GB
  assert.equal(sha(told.join()), PROVED)
  for (const [k, { draw, ...o }] of ASKED.entries()) if (k % 53 === 0) assert.equal(fullJitter(o.attempt, { ...o, rng: () => draw / 256 }), told[k])
  const long = { baseMs: 2 ** 50, capMs: 2 ** 52, rng: () => 0.5 }
  assert.deepEqual([fullJitter(0, long), fullJitter(2 ** 40, { ...long, baseMs: 1 })], [2 ** 39 - 1, 2 ** 39 - 1], 'above 34 years it waits 34 years')
})
