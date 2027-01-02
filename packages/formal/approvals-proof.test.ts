// SPDX-License-Identifier: MIT
// Catches: a payment that starts without enough people, twice, or after a no. approvals-core/ holds the rule in Rattle, proved for any number of
// people and any order of events; HISTORIES go through it here, and through SQLite and PostgreSQL as one of APPROVAL_CASES. `twoAbove`, which
// says how many people an amount needs, is asked beside it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { twoAbove } from '../app/approvals/approvals.ts'
import { digestOfAnswers, HISTORIES, PROVED_ANSWERS } from '../app/approvals/approvals.test.ts'

const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'approvals-core', 'approvals-linux-x64') : null
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT
/** sha256 of what the proved program says of `AMOUNTS`. */
const PROVED_NEEDS = '1fb780a78655ba07227dfd153ab977e655f6d82957c091e39f9ee4019692ac32'
const EDGES = [0, 1, 2, 99, 100, 101, 254, 255]
const AMOUNTS = [0, 1].flatMap((costs) => EDGES.flatMap((amount) => [0, 1].flatMap((limited) => EDGES.map((limit) => [8, costs, amount, limited, limit, 0]))))

function proved(program: string, asked: readonly (readonly number[])[]): number[] {
  const { status, stdout } = spawnSync(program, { input: Buffer.from(asked.flat()), timeout: 20_000 })
  assert.deepEqual([status, stdout.length], [0, asked.length * 2])
  return [...stdout]
}

test('the answers that both databases are held to are those of the proved program', () => {
  assert.equal(new Set(HISTORIES.flat().map(([kind]) => kind)).size, 7, 'everything that can happen does')
  if (PROGRAM !== null) assert.equal(digestOfAnswers(proved(PROGRAM, HISTORIES.flat())), PROVED_ANSWERS)
})

test('one person up to the limit and two above it, as the proved program says; without a limit two', () => {
  const ours = AMOUNTS.flatMap(([, costs, amount = 0, limited, limit = 0]) => {
    const price = costs === 1 ? { amountMinor: amount, currency: 'USD' } : {}
    return [twoAbove(limited === 1 ? { USD: limit } : {})({ scope: 's', kind: 'pay', subject: 'x', body: null, ...price }), 0]
  })
  if (PROGRAM !== null) assert.deepEqual(proved(PROGRAM, AMOUNTS), ours)
  assert.equal(digestOfAnswers(ours), PROVED_NEEDS)
  const one = { scope: 's', kind: 'pay', subject: 'x', body: null, amountMinor: 1, currency: 'USD' }
  for (const odd of [Number.NaN, 10.5, Infinity]) assert.equal(twoAbove({ USD: odd })(one), 2)
})
