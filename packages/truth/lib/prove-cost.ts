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
