// What proving a feature live costs (two verifier runs and its planted mutants), the weight CI's proof shards balance on.
// The numbers are a committed table, packages/truth/proof-costs.json, because every runner must split the list the same way.
// They only balance: an old one makes a shard slower, never wrong. A feature with none weighs the median of the rest, so
// a new feature is neither free nor the heaviest.
import { join } from 'node:path';
import { isRecord, readJsonOrNull } from '../../contract/contract.api.ts';

export const PROOF_COSTS = 'packages/truth/proof-costs.json';

export function proveCosts(repo: string, ids: readonly string[]): (id: string) => number {
  const raw = readJsonOrNull(join(repo, PROOF_COSTS)), known = new Map<string, number>();
  for (const id of ids) {
    const ms = isRecord(raw) ? raw[id] : undefined;
    if (typeof ms === 'number' && ms > 0) known.set(id, ms);
  }
  const sorted = [...known.values()].toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 1;
  return (id) => known.get(id) ?? median;
}

/** The table as the receipts of whole landings give it: per feature the median of what each run paid, in steps of 100 ms, by name. A feature
 *  that no receipt names keeps its cost only while it is in the map, so what is gone from the map leaves the table too. */
export function costsOf(runs: readonly ReadonlyMap<string, number>[], ids: readonly string[], old: (id: string) => number): Record<string, number> {
  return Object.fromEntries(ids.toSorted().map((id) => {
    const paid = runs.flatMap((r) => r.get(id) ?? []).toSorted((a, b) => a - b);
    return [id, Math.max(100, Math.round((paid[Math.floor((paid.length - 1) / 2)] ?? old(id)) / 100) * 100)];
  }));
}
