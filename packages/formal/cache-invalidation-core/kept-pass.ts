// SPDX-License-Identifier: MIT
// Does a pass that was kept still answer for what is here now? src/main.rt holds the rule, proved in Rattle, and holds.bin is what the proved
// program answers to every question there is. The proof covers any two days and finds that they change nothing, so no clock is asked for here.
import { join } from 'node:path'
import { provedTable } from '../proved-table.ts'

/** Everything that an answer rests on, each as the sha256 of its content. */
export interface RestsOn { readonly input: string; readonly rule: string; readonly toolchain: string }
/** `undefined` says that nobody knows, and nothing holds on what is not known. */
export interface KeptPass extends RestsOn { readonly corrupt: boolean | undefined; readonly passed: boolean | undefined }
const SHA256 = /^[0-9a-f]{64}$/
const said = provedTable(join(import.meta.dirname, 'holds.bin'))

/** Two digests that nobody could take are not the same: only a whole sha256 is one. */
export function keptPassHolds(kept: KeptPass, now: RestsOn): boolean {
  const same = (['input', 'rule', 'toolchain'] as const).map((part) => SHA256.test(now[part]) && kept[part] === now[part])
  return said(0, [...same, kept.corrupt, kept.passed]) === 1
}
