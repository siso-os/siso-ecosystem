// SPDX-License-Identifier: MIT
// Catches: a change that lands with more old findings than before, with a required check that did not run, or with a guard waived over the budget
// or after its day. scar-ratchet-core/ holds the rule in Rattle; scarRatchet asks scar-ratchet.wasm, the same source without its promises.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { lowFirst } from '../contract/contract.api.ts'
import { scarRatchet } from './cores.api.ts'
import type { ScarChange, ScarVerdict } from './cores.api.ts'

/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? (process.platform === 'linux' && process.arch === 'x64'
  ? join(import.meta.dirname, 'scar-ratchet-core', 'scar-ratchet-linux-x64') : null)
const SOUND: ScarChange = { held: 5, skippedRequired: 0, waivedGuards: 0, waiverBudget: 0, today: 9, waivedUntil: 0 }
const WAIVED: ScarChange = { ...SOUND, waivedGuards: 2, waiverBudget: 2, waivedUntil: 9 }

/** The rule once more, in plain code. */
function plain(before: number, c: ScarChange): ScarVerdict {
  if (c.held > before || c.skippedRequired > 0) return 'REJECT'
  if (c.waivedGuards === 0) return 'ACCEPT'
  return c.waivedGuards <= c.waiverBudget && c.today <= c.waivedUntil ? 'ACCEPT_WAIVED' : 'REJECT'
}

/** A long line of changes, each with a few findings more, less or as many as main then holds, and what the plain rule says of them. */
function long(many: number): { readonly line: ScarChange[]; readonly verdicts: ScarVerdict[]; readonly held: number } {
  let seed = 20261225, held = START
  const next = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0
    return ((seed ^ (seed >>> 13)) >>> 0) % n
  }
  const line: ScarChange[] = [], verdicts: ScarVerdict[] = []
  for (let k = 0; k < many; k += 1) {
    const waiver = { waivedGuards: next(3), waiverBudget: next(3), today: next(3), waivedUntil: next(3) }
    const c = { held: held + next(4) - 2, skippedRequired: Math.max(0, next(6) - 4), ...waiver }
    const verdict = plain(held, c)
    line.push(c)
    verdicts.push(verdict)
    if (verdict !== 'REJECT') held = c.held
  }
  return { line, verdicts, held }
}
const START = 2 ** 52 + 12_345, LONG = long(5000)

test('a change lands with no more findings held, nothing required skipped, and a waiver only within its budget and its day', () => {
  for (const [c, verdict, held] of [
    [SOUND, 'ACCEPT', 5], [{ ...SOUND, held: 6 }, 'REJECT', 5], [{ ...SOUND, held: 4 }, 'ACCEPT', 4], [{ ...SOUND, held: 0, skippedRequired: 1 }, 'REJECT', 5],
    [WAIVED, 'ACCEPT_WAIVED', 5], [{ ...WAIVED, held: 3 }, 'ACCEPT_WAIVED', 3], [{ ...WAIVED, waivedGuards: 3 }, 'REJECT', 5],
    [{ ...WAIVED, today: 10 }, 'REJECT', 5], [{ ...WAIVED, held: 6 }, 'REJECT', 5], [{ ...WAIVED, skippedRequired: 1 }, 'REJECT', 5],
  ] as const) assert.deepEqual(scarRatchet(5, [c]), { verdicts: [verdict], held }, JSON.stringify(c))
  assert.deepEqual(scarRatchet(7, []), { verdicts: [], held: 7 })
})

test('5,000 changes one after another: each is measured from what the one before it left, and there are never more held than at the start', () => {
  assert.equal(new Set(LONG.verdicts).size, 3)
  assert.ok(LONG.held < START)
  assert.deepEqual(scarRatchet(START, LONG.line), { verdicts: LONG.verdicts, held: LONG.held })
  if (PROGRAM !== null) {
    const numbers = [START, ...LONG.line.flatMap((c) => [c.held, c.skippedRequired, c.waivedGuards, c.waiverBudget, c.today, c.waivedUntil])]
    const { status, stdout } = spawnSync(PROGRAM, { input: Uint8Array.from(numbers.flatMap((n) => lowFirst(n, 7))), timeout: 20_000 })
    assert.equal(status, 0)
    const words = LONG.verdicts.map((v) => ['REJECT', 'ACCEPT', 'ACCEPT_WAIVED'].indexOf(v))
    assert.deepEqual([...stdout], [...words, ...lowFirst(LONG.held, 7)])
  }
})

test('what is no count is no question: it throws, and nothing lands', () => {
  const most = Number.MAX_SAFE_INTEGER
  assert.deepEqual(scarRatchet(most, [{ ...SOUND, held: most }]), { verdicts: ['ACCEPT'], held: most })
  for (const odd of [-1, 0.5, Number.NaN, Infinity, most + 1]) {
    assert.throws(() => scarRatchet(odd, []), /whole numbers from 0/)
    for (const name of ['held', 'skippedRequired', 'waivedGuards', 'waiverBudget', 'today', 'waivedUntil']) {
      assert.throws(() => scarRatchet(5, [SOUND, { ...SOUND, [name]: odd }]), /whole numbers from 0/, `${name} ${String(odd)}`)
    }
  }
})
