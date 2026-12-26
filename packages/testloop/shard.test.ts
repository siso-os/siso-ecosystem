import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runTs } from '../../test-support/harness.ts';
import { DEFAULT_GLOBS, discover } from './glob.ts';
import { costsFrom, shardFiles, TEST_COSTS } from './shard.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'siso-shard-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });

function share(root: string, files: readonly string[], shard: string): string[] {
  const r = shardFiles(root, files, shard);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.value;
}

test('the shares of this repo hold every test file exactly once, for any number of runners', () => {
  const files = discover(ROOT, DEFAULT_GLOBS);
  for (const n of [1, 2, 3, 5, 8]) {
    const all = Array.from({ length: n }, (_, i) => share(ROOT, files, `${i + 1}/${n}`));
    assert.deepEqual(all.flat().toSorted(), files.toSorted(), `${n} runners`);
  }
});

test('the split does not depend on list order, and a costly file gets a runner to itself', () => {
  mkdirSync(dirname(join(dir, TEST_COSTS)), { recursive: true });
  writeFileSync(join(dir, TEST_COSTS), JSON.stringify({ 'a.test.ts': 90_000, 'b.test.ts': 'not a number' }));
  const files = ['c.test.ts', 'a.test.ts', 'b.test.ts', 'd.test.ts'];
  assert.deepEqual(share(dir, files, '1/2'), ['a.test.ts']);
  assert.deepEqual(share(dir, files.toReversed(), '2/2'), ['b.test.ts', 'c.test.ts', 'd.test.ts']);
});

test('a share that is malformed, out of range or empty is refused, never run as nothing', () => {
  for (const bad of ['', '0/3', '4/3', '1', '1/3 ', '1/65']) assert.equal(shardFiles(ROOT, ['a.test.ts'], bad).ok, false, bad);
  assert.equal(shardFiles(dir, ['a.test.ts'], '2/2').ok, false, 'one file on two runners leaves the second with nothing');
});

test('the costs come from the logs: the middle pass of each file, no red one, and only what is worth a line', () => {
  const log = (a: number, b: number): string => `2026-12-25T00:00:00.1Z PASS a.test.ts ${a} ms (cold)\n2026-12-25T00:00:00.1Z PASS b.test.ts ${b} ms\n`;
  const other = 'FAIL a.test.ts 90000 ms\nPASS gone.test.ts 7000 ms\nPASS every selected test file is green';
  const logs = [log(3000, 1999), log(9000, 1999), log(5000, 1999) + other];
  const old = (f: string): number => (f === 'c.test.ts' ? 4000 : 1000);
  assert.deepEqual(costsFrom(logs, ['d.test.ts', 'c.test.ts', 'b.test.ts', 'a.test.ts'], old), { 'a.test.ts': 5000, 'c.test.ts': 4000 });
  assert.deepEqual(costsFrom([log(2000, 1)], ['a.test.ts'], old), { 'a.test.ts': 2000 }, 'two seconds is worth a line');
});

test('test-costs writes the table from logs, and leaves it alone when they name no test of this repo', () => {
  const repo = mkdtempSync(join(dir, 'repo-')), table = join(repo, TEST_COSTS), log = join(repo, 'log');
  const run = (...a: string[]) => runTs('packages/testloop/bin/test-costs.ts', ['--repo', repo, ...a]);
  for (const f of ['packages/m/a.test.ts', TEST_COSTS]) {
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    writeFileSync(join(repo, f), '{}');
  }
  writeFileSync(log, 'PASS other/x.test.ts 5000 ms\n');
  assert.deepEqual([run().status, run(log).status, readFileSync(table, 'utf8')], [2, 2, '{}']);
  writeFileSync(log, 'PASS packages/m/a.test.ts 5000 ms\n');
  const r = run(log);
  assert.deepEqual([r.status, r.stdout, readFileSync(table, 'utf8')], [0, 'test-costs: 1 of 1 files hold 5 s\n', '{\n  "packages/m/a.test.ts": 5000\n}\n']);
});
