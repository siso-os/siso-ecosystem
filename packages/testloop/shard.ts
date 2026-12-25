// One runner's share of the suite: `siso-test --shard i/n`. Every runner splits the same sorted list by the same committed
// costs, so the n shares hold each file exactly once. The costs (test-costs.json: milliseconds in a CI run, files of two
// seconds and up) only balance: an old one makes a share slower, never wrong. On 24 Dec 2026 half the test time was in files the table
// did not have, so one runner had 1.7 times the work of another. `npm run test-costs -- <log ..>` makes it again (bin/test-costs.ts).
import { join } from 'node:path';
import { err, ok, type Parsed } from '../contract/index.ts';
import { inShard, isRecord, parseShard, readJsonOrNull } from '../contract/contract.api.ts';
import { UNKNOWN_MS } from './plan.ts';

export const TEST_COSTS = 'packages/testloop/test-costs.json';

/** What a file cost in a CI run, for a machine that never ran it. */
export function testCosts(root: string): (file: string) => number {
  const raw = readJsonOrNull(join(root, TEST_COSTS));
  return (file) => {
    const ms = isRecord(raw) ? raw[file] : undefined;
    return typeof ms === 'number' && ms > 0 ? ms : UNKNOWN_MS;
  };
}

/** The table, from what the runs' logs say: the median of each file's passes, of `least` ms and up. A file no log names keeps its old cost. */
export function costsFrom(logs: readonly string[], files: readonly string[], old: (file: string) => number, least = 2 * UNKNOWN_MS): Record<string, number> {
  const seen = new Map<string, number[]>();
  for (const m of logs.join('\n').matchAll(/\bPASS (\S+) +(\d+) ms\b/g)) seen.set(m[1] ?? '', [...seen.get(m[1] ?? '') ?? [], Number(m[2])]);
  const median = (ms: readonly number[]): number | undefined => ms.toSorted((a, b) => a - b)[ms.length >> 1];
  const costs = files.toSorted().map((f): [string, number] => [f, median(seen.get(f) ?? []) ?? old(f)]);
  return Object.fromEntries(costs.filter(([, ms]) => ms >= least));
}

export function shardFiles(root: string, files: readonly string[], shard: string): Parsed<string[]> {
  const s = parseShard(shard);
  if (s === null) return err(`--shard ${shard}: i/n with 1 <= i <= n <= 64`);
  const mine = inShard([...new Set(files)].toSorted(), s, testCosts(root));
  return mine.length === 0 ? err(`--shard ${shard}: ${files.length} test file(s) leave this share empty`) : ok(mine);
}
