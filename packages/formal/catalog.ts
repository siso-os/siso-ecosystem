// SPDX-License-Identifier: MIT
// Each adapter stays with the slice that owns it. Loading money should never start the CI or deploy tools.
const reliability = () => import('../contract/reliability.api.ts');
const deploy = () => import('@siso/ecosystem/deploy');
const local = () => import('./cores.api.ts');

function core<T>(runtime: 'wasm' | 'table' | 'typescript', load: () => Promise<T>, table: string | null = null) {
  return { runtime, load, table } as const;
}

/**
 * import { rattleCores } from '@siso/ecosystem/formal';
 * const { splitHamilton } = await rattleCores.money.load();
 *
 * Keys match <key>-core and <key>-proof.test.ts. The proof covers the Rattle source.
 * TypeScript implementations are compared with its answers. A table is a checked-in
 * lookup file in the core directory and may cover only part of a Wasm rule.
 */
export const rattleCores = {
  'agent-lease': core('wasm', () => reliability().then(({ EMPTY_BOOK, claimLease, releaseLease, renewLease }) =>
    ({ EMPTY_BOOK, claimLease, releaseLease, renewLease }))),
  approvals: core('typescript', () => import('@siso/ecosystem/approvals').then(({ createApprovals, twoAbove }) => ({ createApprovals, twoAbove }))),
  backoff: core('wasm', () => reliability().then(({ fullJitter }) => ({ fullJitter }))),
  'cache-invalidation': core('table', () => local().then(({ keptPassHolds }) => ({ keptPassHolds })), 'holds.bin'),
  'egress-relay': core('wasm', () => reliability().then(({ stepProvedRelay }) => ({ stepProvedRelay })), 'states.bin'),
  'external-write': core('wasm', () => reliability().then(({ classifyProved, stepProvedWrite }) => ({ classifyProved, stepProvedWrite }))),
  landing: core('wasm', () => import('@siso/ecosystem/ci').then(({ landingLine }) => ({ landingLine }))),
  ledger: core('typescript', () => reliability().then(({ IdempotencyLedger, RetryBudget }) => ({ IdempotencyLedger, RetryBudget }))),
  money: core('wasm', () => import('../contract/money-rattle.api.ts')),
  'policy-rls': core('wasm', () => import('../contract/policy-rls.api.ts')),
  release: core('typescript', () => deploy().then(({ initial, step, enabled, broken }) => ({ initial, step, enabled, broken }))),
  'release-crash': core('wasm', () => deploy().then(({ decideReleaseCrash, isReleaseFrameValid, releaseFrameChecksum }) =>
    ({ decideReleaseCrash, isReleaseFrameValid, releaseFrameChecksum }))),
  'scar-ratchet': core('wasm', () => local().then(({ scarRatchet }) => ({ scarRatchet }))),
  'secret-egress': core('table', () => local().then(({ mayGrant }) => ({ mayGrant })), 'egress.bin'),
  shard: core('wasm', () => import('../contract/contract.api.ts').then(({ inShard, parseShard }) => ({ inShard, parseShard })), 'there.bin'),
} as const;
