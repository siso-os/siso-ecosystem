// What proving a feature live costs in processor time (two verifier runs and its planted mutants), the weight CI's proof shards balance on.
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

/** What the ended children of a process used, and theirs, in ms, from its line in /proc/<pid>/stat: fields 16 and 17, in hundredths of a second.
 *  The program's name stands in brackets before them and may hold spaces and brackets of its own. */
export function childMs(stat: string): number {
  const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return (Number(after[13]) + Number(after[14])) * 10;
}

/** The table with what was measured now, in steps of 100 ms, by name. What was not measured keeps its weight, and what is gone from the map
 *  leaves the table too. */
export const costsOf = (paid: ReadonlyMap<string, number>, ids: readonly string[], old: (id: string) => number): Record<string, number> =>
  Object.fromEntries(ids.toSorted().map((id) => [id, Math.max(100, Math.round((paid.get(id) ?? old(id)) / 100) * 100)]));
