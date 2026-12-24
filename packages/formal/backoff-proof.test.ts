// SPDX-License-Identifier: MIT
// Catches: a retry that waits longer than its cap or its curve allows, or for a time that is no number (base 0 once gave NaN from attempt 1024
// on, and a timer takes NaN for no wait). backoff-core/ holds the rule in Rattle, proved for every base and attempt; here fullJitter and the
// proved program answer the same questions.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { fullJitter } from '../contract/reliability.api.ts'

/** sha256 of the proved program's answers to `ASKED`. Where it runs (Linux x64) it is asked again; elsewhere the code is held to this. */
const PROVED = 'ae8ca2764b780971bfb18af62e23612ff57e24d24736026f7c6d19f55f8e0a64'
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'backoff-core', 'backoff-linux-x64') : null
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT
const BASES = [0, 1, 2, 3, 10, 50, 100, 500, 1000, 65_537, 4_294_967_295], CAPS = [0, 1, 7, 999, 1000, 2000, 8000, 60_000, 4_294_967_295]
const ATTEMPTS = [...Array.from({ length: 36 }, (_, k) => k), 63, 64, 1023, 1024, 1025, 2000], DRAWS = [0, 1, 127, 128, 254, 255]
const ASKED = BASES.flatMap((baseMs) => CAPS.flatMap((capMs) => ATTEMPTS.flatMap((attempt) => DRAWS.map((draw) => ({ baseMs, capMs, attempt, draw })))))

const digest = (waits: readonly number[]): string => createHash('sha256').update(waits.join()).digest('hex')
function proved(program: string): number[] {
  const input = Buffer.alloc(ASKED.length * 11)
  for (const [k, q] of ASKED.entries()) {
    input.writeUInt32LE(q.baseMs, k * 11); input.writeUInt32LE(q.capMs, k * 11 + 4)
    input.writeUInt16LE(q.attempt, k * 11 + 8); input.writeUInt8(q.draw, k * 11 + 10)
  }
  const { status, stdout } = spawnSync(program, { input, maxBuffer: 1 << 26, timeout: 20_000 })
  assert.deepEqual([status, stdout.length], [0, ASKED.length * 4])
  return ASKED.map((_, k) => stdout.readUInt32LE(k * 4))
}

test('a retry waits as long as the proved program says, at every base, cap and attempt', () => {
  const ours = ASKED.map(({ draw, ...o }) => fullJitter(o.attempt, { ...o, rng: () => draw / 256 }))
  if (PROGRAM !== null) assert.deepEqual(ours, proved(PROGRAM))
  assert.equal(digest(ours), PROVED)
})
