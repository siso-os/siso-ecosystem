// Catches: a benchmark that calls different answers the same, misses an old one, counts time or CPU for the wrong side, or passes below its floor.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { cpuOf, joined, report, shareOf } from './warm-spawn-bench.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'siso-warm-bench-test-')));
after(() => { rmSync(home, { recursive: true, force: true }); });
const put = (file: string, text: string): string => {
  const path = join(home, file);
  writeFileSync(path, text);
  return path;
};
put('package.json', '{"type":"module"}');
const SAME = put('same.ts', `console.log('same', process.argv.slice(2).join('+')); process.exitCode = 3;`);
const LEAVES = put('leaves.js', `globalThis.mine = 1;`);
const COMMON = put('common.cjs', `console.log(typeof require);`);
const DIFFERS = put('differs.ts', `throw new Error('who started this is in the stack');`);
const RESTLESS = put('restless.ts', `console.log(process.hrtime().join());`);

interface Said { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly out: Readonly<Record<string, unknown>> }
function bench(commands: readonly string[], ...options: readonly string[]): Said {
  const list = put('commands.txt', `${commands.join('\n')}\n`), out = join(home, 'out.json');
  rmSync(out, { force: true });
  const args = [join(import.meta.dirname, 'warm-spawn-bench.ts'), list, '--rounds', '2', '--size', '1', '--out', out, ...options];
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8' }), all = existsSync(out) ? parseJson(readFileSync(out, 'utf8')) : {};
  assert.ok(isRecord(all));
  return { status, stdout, stderr, out: all };
}

test('the same answers: green, with what each command did on the pool, and every process of it counted', () => {
  const at = performance.now(), { status, stdout, stderr, out } = bench([`${SAME} a b`, COMMON, LEAVES]), all = performance.now() - at;
  assert.equal(status, 0, stdout + stderr);
  assert.doesNotMatch(stdout, /RED/);
  const { pairs, different, edits, fresh, processes, rows, gain, boot } = out;
  assert.deepEqual({ pairs, different, edits, fresh, processes }, { pairs: 6, different: 0, edits: 2, fresh: 2, processes: 3 });
  assert.ok(Array.isArray(rows) && rows.every(isRecord) && isRecord(gain) && Number(boot) > 0 && Number(gain['wall']) > 0);
  assert.deepEqual(rows.map((row) => row['command']), [`${SAME} a b`, COMMON, LEAVES]);
  assert.deepEqual(rows.map((row) => String(row['notes']).split(':')[0]), ['', 'needs its own', 'new mine']);
  assert.ok(rows.every((row) => Number(row['node']) > 0 && Number(row['pool']) > 0));
  assert.ok(rows.reduce((sum, row) => sum + Number(row['node']) + Number(row['pool']), 0) < all, 'the parts take no longer than the whole');
  assert.equal(typeof gain['cpu'], existsSync('/proc/self/stat') ? 'number' : 'object', 'only Linux says it');
  assert.match(stdout, /\| .*same\.ts a b \| [\d.]+ \| [\d.]+ \| [\d.]+ \| 0 \|  \|/);
});

test('an answer that differs, and a gain below the floor: red. A program that never says the same twice: nothing to compare', () => {
  const differs = bench([DIFFERS, SAME]);
  assert.deepEqual([differs.status, differs.out['different']], [1, 2]);
  assert.match(differs.stdout, /RED: 2 different, 2 of 2 edits seen, floor 0/);
  assert.equal(bench([SAME], '--floor', '1000').status, 1);
  const restless = bench([SAME, RESTLESS]);
  assert.equal(restless.status, 1);
  assert.match(restless.stderr, /not the same in two real processes: \S+restless\.ts\n/);
});

test('the numbers: all milliseconds of both sides, the start of the pool on its side, and bands by the real process', () => {
  const { on, ...said } = report({
    rows: [
      { command: 'a', node: [40, 30, 50], pool: [5, 4, 6], different: 0, notes: new Set() },
      { command: 'b', node: [80, 90, 70], pool: [20, 40, 30], different: 2, notes: new Set(['pid', 'unref']) },
      { command: 'c', node: [100, 100, 100], pool: [10, 90, 20], different: 0, notes: new Set() },
      { command: 'd', node: [49, 51, 50], pool: [50, 50, 50], different: 0, notes: new Set() },
    ],
    rounds: 3, processes: 4, boot: 85, cpu: { node: 900, pool: 400 }, fresh: 2,
  });
  assert.match(on, /^Node v/);
  assert.deepEqual(said, {
    pairs: 12, different: 2, edits: 3, fresh: 2, processes: 4, boot: 85, gain: { wall: 1.76, cpu: 2.25 },
    bands: [
      { node: '0 to 50 ms', commands: 1, wall: 8, fiveTimes: 1 }, { node: '50 to 100 ms', commands: 2, wall: 1.63, fiveTimes: 0 },
      { node: '100 to Infinity ms', commands: 1, wall: 2.5, fiveTimes: 1 },
    ],
    rows: [
      { command: 'a', node: 40, pool: 5, gain: 8, different: 0, notes: '' }, { command: 'b', node: 80, pool: 30, gain: 2.7, different: 2, notes: 'pid; unref' },
      { command: 'c', node: 100, pool: 20, gain: 5, different: 0, notes: '' }, { command: 'd', node: 50, pool: 50, gain: 1, different: 0, notes: '' },
    ],
  });
  // Fields 14 to 17, in hundredths of a second. The name in brackets can hold anything.
  assert.equal(cpuOf('7 (a) b (c) S 1 7 7 0 -1 4194560 100 200 0 0 12 3 400 50 20 0 1 0 999 1 1'), 4650);
});

test('shares measured on machines of their own are one list again, and a share that is missing is not a gain', () => {
  const list = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(['0/2', '1/2'].map((share) => shareOf(list, share)), [['a', 'c', 'e'], ['b', 'd']]);
  assert.deepEqual(shareOf(list, '0/1'), list);
  for (const wrong of ['2/2', '0/0', '5/6', 'x', '']) assert.throws(() => shareOf(list, wrong), /not a share/, wrong);

  const share = (commands: readonly string[], fresh: number, rounds = 2) => ({
    rows: commands.map((command) => ({ command, node: [40, 60], pool: [10, 10], different: command === 'd' ? 1 : 0, notes: command === 'e' ? ['pid'] : [] })),
    rounds, processes: 3, boot: 100, cpu: { node: 300, pool: 100 }, fresh,
  });
  const whole = joined(list, [share(['a', 'c', 'e'], 2), share(['b', 'd'], 1)]);
  const { gain, pairs, different, edits, fresh, processes, boot, rows } = report(whole);
  // 500 ms in real processes; 100 in the pools, and 200 until both were up.
  assert.deepEqual([gain, pairs, different, edits, fresh, processes, boot], [{ wall: 1.67, cpu: 3 }, 10, 1, 2, 1, 6, 200]);
  assert.equal(rows.find((row) => row.command === 'e')?.notes, 'pid');

  assert.throws(() => joined(list, [share(['a', 'c', 'e'], 2)]), /each command once/);
  assert.throws(() => joined(list, [share(['a', 'c', 'e'], 2), share(['b', 'd', 'a'], 2)]), /each command once/);
  assert.throws(() => joined(list, [share(['a', 'c', 'e'], 2), share(['b', 'd'], 3, 3)]), /different numbers of rounds/);
  assert.throws(() => joined(list, [share(['a', 'c', 'e'], 2), { rows: [] }]), /not what a share says/);
  assert.throws(() => joined(['a'], [{ ...share(['a'], 2), rows: [{ command: 'a', node: [], pool: [1], different: 0, notes: [] }] }]), /not a row/);
});
