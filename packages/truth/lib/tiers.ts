// Test-tier tagging. Every mutant row may name the tier of the test that attacks it; a kill by a `fake`-tier test
// (in-memory stand-ins, mocked fetch, fakeDb) is reported but never counts as an event in K.
export const TEST_TIERS = Object.freeze(['fake', 'pglite', 'pg16', 'browser', 'recording', 'unit'] as const);
export type TestTier = (typeof TEST_TIERS)[number];
export const isTier = (t: unknown): t is TestTier => TEST_TIERS.some((x) => x === t);

type KillRow = { readonly status?: string; readonly tier?: string | null; readonly killedBy?: { readonly tier?: string | null } | null };
/** The tier a ledger row was killed by: killedBy.tier, else the row's own tier, else null (untagged). */
const killTier = (row: KillRow): string | null => row.killedBy?.tier ?? row.tier ?? null;
/** Whether a KILLED row's kill is an event in K. */
export const killCounts = (row: KillRow): boolean => row.status === 'KILLED' && killTier(row) !== 'fake';
