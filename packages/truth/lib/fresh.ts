// Two freshness rules (FABLE-2 §4): a fact about the tree is fresh by hash; a fact about the world is fresh by date.
// Age on a tree fact re-runs proofs on unchanged trees and passes stale proofs on changed ones, so it is never used.
export type Freshness = 'fresh' | 'stale' | 'missing' | 'invalid';

/** Tree fact: produced at `fact.tree` (or `fact.inputs.sha256` when the caller hashes inputs); fresh iff equal. */
export function treeFresh(fact: unknown, tree: string): Freshness {
  if (fact === undefined) return 'missing';
  if (typeof fact !== 'object' || fact === null) return 'invalid';
  const f = fact as { tree?: unknown };
  if (typeof f.tree !== 'string' || !f.tree) return 'invalid';
  return f.tree === tree ? 'fresh' : 'stale';
}

/** World fact: measured at `measuredAt` (ISO), valid `ttlDays`; fresh iff now is inside [measuredAt, measuredAt + ttl]. */
export function worldFresh(fact: { measuredAt?: unknown; ttlDays?: unknown }, now: number): Freshness {
  const at = typeof fact.measuredAt === 'string' ? Date.parse(fact.measuredAt) : NaN;
  const ttl = typeof fact.ttlDays === 'number' ? fact.ttlDays : NaN;
  if (Number.isNaN(at) || !(ttl > 0)) return 'invalid';
  if (at > now) return 'invalid';
  return now - at <= ttl * 86_400_000 ? 'fresh' : 'stale';
}
