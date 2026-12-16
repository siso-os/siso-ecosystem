// What re-proving a feature live costs, the weight CI's proof shards balance on: the `ms` its committed docs/receipts
// receipt recorded when it was proved (two verifier runs and its planted mutants). A feature with no recorded cost
// weighs the median of the rest, so a new feature is neither free nor the heaviest.
import { join } from 'node:path';
import { parseReceipt, readJsonOrNull } from '../../contract/contract.api.ts';

export function proveCosts(repo: string, ids: readonly string[]): (id: string) => number {
  const known = new Map<string, number>();
  for (const id of ids) {
    const r = parseReceipt(readJsonOrNull(join(repo, 'docs/receipts', `${id}.json`)));
    if (r.ok && r.value.ms !== undefined) known.set(id, r.value.ms);
  }
  const sorted = [...known.values()].toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 1;
  return (id) => known.get(id) ?? median;
}
