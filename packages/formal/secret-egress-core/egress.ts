// SPDX-License-Identifier: MIT
// May an artifact leave for a public place? src/main.rt holds the rule, proved in Rattle, and egress.bin is what the proved program answers to
// every question there is. This file only looks the answer up.
import { join } from 'node:path'
import { provedTable } from '../proved-table.ts'

/** What is known of an artifact. `undefined` says that nobody knows, and what is not known does not leave. */
export interface Artifact {
  /** It is labelled for the public. Without that label it is a tenant's, and stays. */
  readonly publicOss: boolean | undefined
  readonly privateVault: boolean | undefined
  readonly complianceFenced: boolean | undefined
  readonly liveFrozen: boolean | undefined
  readonly secretHit: boolean | undefined
  readonly unscanned: boolean | undefined
}
const WORDS = ['REFUSE', 'ALLOW_PUBLIC_CI', 'ALLOW_PUBLIC_EGRESS'] as const
export type PublicGrant = Exclude<typeof WORDS[number], 'REFUSE'>
const said = provedTable(join(import.meta.dirname, 'egress.bin'))

/** Does the proved rule give this artifact this grant? */
export function mayGrant(grant: PublicGrant, a: Artifact): boolean {
  const place = WORDS.indexOf(grant)
  return said(place, [a.publicOss, a.privateVault, a.complianceFenced, a.liveFrozen, a.secretHit, a.unscanned]) === place
}
