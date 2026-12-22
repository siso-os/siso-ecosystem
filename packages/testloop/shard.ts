// One runner's share of the suite: `siso-test --shard i/n`. Every runner splits the same sorted list by the same committed
// costs, so the n shares hold each file exactly once. The costs (test-costs.json: milliseconds in a CI run, files of two
// seconds and up) only balance: an old one makes a share slower, never wrong.
import { join } from 'node:path';
import { err, ok, type Parsed } from '../contract/index.ts';
import { inShard, isRecord, parseShard, readJsonOrNull } from '../contract/contract.api.ts';
import { UNKNOWN_MS } from './plan.ts';

export const TEST_COSTS = 'packages/testloop/test-costs.json';

export function shardFiles(root: string, files: readonly string[], shard: string): Parsed<string[]> {
  const s = parseShard(shard);
  if (s === null) return err(`--shard ${shard}: i/n with 1 <= i <= n <= 64`);
  const raw = readJsonOrNull(join(root, TEST_COSTS));
  const mine = inShard([...new Set(files)].toSorted(), s, (file) => {
    const ms = isRecord(raw) ? raw[file] : undefined;
    return typeof ms === 'number' && ms > 0 ? ms : UNKNOWN_MS;
  });
  return mine.length === 0 ? err(`--shard ${shard}: ${files.length} test file(s) leave this share empty`) : ok(mine);
}
