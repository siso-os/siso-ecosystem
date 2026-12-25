// SPDX-License-Identifier: MIT
// May a change land, seen from the mistakes that must not come back? src/main.rt holds the rule, proved in Rattle for every number and any line
// of changes; scar-ratchet.wasm is the same source. This file only turns the numbers into bytes and back.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lowFirst, provedCore } from '../../contract/contract.api.ts'
import { invariant } from '../../contract/index.ts'

export interface ScarChange {
  /** Old findings that are still held with this change. */
  readonly held: number
  /** Required checks that did not run. */
  readonly skippedRequired: number
  /** Scars whose guard no longer catches the mistake planted for it, and how many may be so, up to and with the day `waivedUntil`. */
  readonly waivedGuards: number
  readonly waiverBudget: number
  /** Both days counted from the same one. */
  readonly today: number
  readonly waivedUntil: number
}
export type ScarVerdict = 'REJECT' | 'ACCEPT' | 'ACCEPT_WAIVED'
const ask = provedCore(() => readFileSync(join(import.meta.dirname, 'scar-ratchet.wasm')))

/** What becomes of each of these changes, one after another, and how many findings are held after the last: never more than `held`. */
export function scarRatchet(held: number, line: readonly ScarChange[]): { readonly verdicts: readonly ScarVerdict[]; readonly held: number } {
  const numbers = [held, ...line.flatMap((c) => [c.held, c.skippedRequired, c.waivedGuards, c.waiverBudget, c.today, c.waivedUntil])]
  invariant(numbers.every((n) => Number.isSafeInteger(n) && n >= 0), 'the scar ratchet counts in whole numbers from 0')
  const said = [...ask(numbers.flatMap((n) => lowFirst(n, 7)))]
  return {
    verdicts: said.slice(0, line.length).map((word) => word === 1 ? 'ACCEPT' : word === 2 ? 'ACCEPT_WAIVED' : 'REJECT'),
    held: said.slice(line.length).reduceRight((n, byte) => n * 256 + byte, 0),
  }
}
