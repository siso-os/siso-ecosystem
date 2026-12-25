// SPDX-License-Identifier: MIT
// Catches: a program that says skip where the rule says run. prove-core.sh asks for it by PROGRAM: the proved one, and those with a planted mistake
// (mistakes.txt), for which this file must be red. Where it does not run (anything but Linux on x64) the plain code is held to its answers.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { questions } from './fixtures/questions.ts'
import { holds } from './holds.core.ts'

const PROGRAM = process.env['PROGRAM'] ?? (process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'core', 'holds-linux-x64') : null)
const sized = (record: Uint8Array): Uint8Array[] => {
  const size = Buffer.alloc(4)
  size.writeUInt32LE(record.length)
  return [size, record]
}

test('4,000 kept records: the program skips where the plain code does, and gives no answer to a question that ends in the middle', () => {
  const asked = questions(4000), plain = asked.map(([kept, now]) => holds(kept, now) ? '1' : '0').join('')
  assert.match(plain, /^(?=.*1)(?=.*0)/)
  if (PROGRAM !== null) {
    const input = Buffer.concat(asked.flatMap(([kept, now]) => [...sized(kept), ...sized(now)]))
    const run = (bytes: Uint8Array): [number | null, string] => {
      const { status, stdout } = spawnSync(PROGRAM, { input: bytes, encoding: 'utf8', timeout: 20_000 })
      return [status, stdout.trim()]
    }
    assert.deepEqual(run(input), [0, plain])
    for (const less of [1, 3]) assert.deepEqual(run(input.subarray(0, input.length - less)), [2, ''])
  }
})
