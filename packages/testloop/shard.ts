// One runner's share of the suite: `siso-test --shard i/n`. Every runner splits the same sorted list by the same committed
// costs, so the n shares hold each file exactly once. The costs (test-costs.json: milliseconds in a CI run, files of two
// seconds and up) only balance: an old one makes a share slower, never wrong. On 24 Dec 2026 half the test time was in files the table
// did not have, so one runner had 1.7 times the work of another. `npm run test-costs -- <log ..>` makes it again (bin/test-costs.ts).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Parsed } from '../contract/index.ts';
import { inShard, isRecord, parseShard, readJsonOrNull } from '../contract/contract.api.ts';
import { UNKNOWN_MS } from './plan.ts';

export const TEST_COSTS = 'packages/testloop/test-costs.json';

// An extracted package may keep the table beside its tests, with keys from the original monorepo.
export function costTable(root: string): string {
  return existsSync(join(root, TEST_COSTS)) ? TEST_COSTS : 'test-costs.json';
}

const normalize = (file: string) => file.replaceAll('\\', '/').replace(/^\.\//, '');

function costIndex(raw: unknown): (file: string) => number {
  const exact = new Map<string, number>(), suffix = new Map<string, number>();
  for (const [path, ms] of Object.entries(isRecord(raw) ? raw : {})) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) continue;
    const clean = normalize(path);
    exact.set(clean, ms);
    for (let i = clean.indexOf('/'); i >= 0; i = clean.indexOf('/', i + 1)) {
      const key = clean.slice(i + 1);
      suffix.set(key, suffix.has(key) ? UNKNOWN_MS : ms);
    }
  }
  return (path) => exact.get(normalize(path)) ?? suffix.get(normalize(path)) ?? UNKNOWN_MS;
}

/** What a file cost in a CI run, for a machine that never ran it. */
export function testCosts(root: string): (file: string) => number {
  return costIndex(readJsonOrNull(join(root, costTable(root))));
}

/** The table, from what the runs' logs say: the median of each file's passes, of `least` ms and up. A file no log names keeps its old cost. */
export function costsFrom(logs: readonly string[], files: readonly string[], old: (file: string) => number, least = 2 * UNKNOWN_MS): Record<string, number> {
  const seen = new Map<string, number[]>();
  const known = new Set(files);
  for (const m of logs.join('\n').matchAll(/\bPASS (.+?) +(\d+) ms\b/g)) {
    let name = normalize(m[1] ?? '');
    while (!known.has(name) && name.includes('/')) name = name.slice(name.indexOf('/') + 1);
    if (known.has(name)) seen.set(name, [...seen.get(name) ?? [], Math.max(1, Number(m[2]))]);
  }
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
