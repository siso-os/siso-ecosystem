import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, must, put } from '../../test-support/support.ts';
import { laneFiles, readTestLane, runTestLane, type TestLane } from './test-lane.ts';

const steps = [
  { name: 'test', cmd: ['node', '--test'] }, { name: 'named', cmd: ['node', '--test', 'a/*.test.ts'] }, { name: 'py', cmd: ['python3', '-m', 'pytest'] },
  { name: 'flags', cmd: ['node', '--test', '--test-only'] },
];
const read = (tests: unknown, globs: string[] = ['**/*.test.ts']) => readTestLane(tests, steps, globs);
const lane = (tests: unknown): TestLane => must(read(tests));
const SISO = { check: 'test', with: 'siso-test' }, SHARDS = { check: 'py', with: 'file-shards', globs: ['t/*.mjs'], processes: 3 };

function repoWith(t: TestContext, files: Record<string, string>): string {
  const repo = makeTmp(t, 'test-lane');
  put(repo, files);
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  return repo;
}

test('a lane names a real check, and siso-test only takes over a command it can stand in for', () => {
  assert.equal(read(undefined), undefined);
  assert.deepEqual(lane(SISO).globs, ['**/*.test.ts']);
  assert.deepEqual(read({ ...SISO, check: 'named' }, ['a/*.test.ts'])?.globs, ['a/*.test.ts']);
  assert.equal(lane(SHARDS).processes, 3);
});

test('a contract that could lose a test is refused', () => {
  for (const [bad, globs] of [
    [{ ...SISO, check: 'nope' }], [{ ...SISO, check: 'py' }], [{ ...SISO, check: 'flags' }], [{ ...SISO, check: 'named' }], [SISO, []],
    [{ ...SISO, processes: 2 }], [{ ...SISO, with: 'jest' }], [{ ...SHARDS, globs: [] }], [{ ...SHARDS, globs: ['../x'] }],
    [{ ...SHARDS, processes: 0 }], [{ ...SISO, x: 1 }], ['siso-test'],
  ] as [unknown, string[]?][]) assert.throws(() => read(bad, globs), Error, JSON.stringify(bad));
});

test('no test file is left out: every one lands on one machine, and what only node --test finds is an error', () => {
  const all = ['a.test.ts', 'src/b.test.ts', 'src/b.ts', 'test-support.txt'];
  assert.deepEqual(laneFiles(lane(SISO), all), ['a.test.ts', 'src/b.test.ts']);
  const shares = [1, 2].flatMap(index => laneFiles(lane(SISO), [...all, 'c.test.ts', 'd.test.ts'], { index, count: 2 }));
  assert.deepEqual(shares.toSorted(), ['a.test.ts', 'c.test.ts', 'd.test.ts', 'src/b.test.ts']);
  for (const lost of ['test/helper.js', 'x-test.mjs', 'x_test.ts', 'test.cjs', 'lib/test-x.ts', 'x.test.mts']) {
    assert.throws(() => laneFiles(lane(SISO), [...all, lost]), /testGlobs leaves out/, lost);
  }
  assert.throws(() => laneFiles(lane(SISO), ['src/b.ts']), /no test file matches/);
  const [first, second] = [1, 2].map(index => () => laneFiles(lane(SISO), ['a.test.ts'], { index, count: 2 }));
  const idle = [must(first), must(second)].filter(share => {
    try { share(); return false; } catch (error) { return /more machines than test files/.test(String(error)); }
  });
  assert.equal(idle.length, 1, 'one of two machines has no file, and says so');
});

const NODE_TEST = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n";
test('siso-test runs the lane, and a red file is named for the digest', async t => {
  const repo = repoWith(t, { 'ok.test.ts': `${NODE_TEST}test('adds', () => { assert.equal(1 + 1, 2); });\n` });
  const run = () => runTestLane(lane(SISO), { repo, env: { PATH: process.env['PATH'], HOME: repo }, sisoTest: join(KIT_ROOT, 'bin/siso-test.ts') });
  const green = await run();
  assert.equal(green.ok, true, green.log);
  assert.equal(green.files, 1);
  put(repo, { 'bad.test.ts': `${NODE_TEST}test('pays once', () => { assert.fail('paid twice'); });\n` });
  const red = await run();
  assert.equal(red.ok, false);
  assert.match(red.log, /^not ok 1 - bad\.test\.ts > pays once\n {2}error: .*paid twice/m);
});

test('a kit that ends without a report is red', async t => {
  const repo = repoWith(t, { 'ok.test.ts': '', 'mute.mjs': '' });
  const { ok, log } = await runTestLane(lane(SISO), { repo, env: { PATH: process.env['PATH'] }, sisoTest: join(repo, 'mute.mjs') });
  assert.equal(ok, false);
  assert.match(log, /ended without a report/);
});

test('file shards give each process its own files and folders, and one red process makes the lane red', async t => {
  const say = "console.log(process.env.XDG_STATE_HOME, ...process.argv.slice(2));"
    + "process.exitCode = process.argv.includes('t/3.mjs') && process.env.RED ? 1 : 0;";
  const repo = repoWith(t, { 'runner.mjs': say, 't/1.mjs': '', 't/2.mjs': '', 't/3.mjs': '', 't/4.mjs': '', 't/5.mjs': '' });
  const shards: TestLane = { ...lane(SHARDS), cmd: [process.execPath, 'runner.mjs'] };
  const base = { XDG_STATE_HOME: join(repo, '.out/state'), SISO_TEST_MAX_CONCURRENCY: '3' };
  const run = (extra: NodeJS.ProcessEnv) => runTestLane(shards, { repo, env: { ...base, ...extra } });
  const green = await run({}), rows = green.log.trim().split(/\n+/).map(line => line.split(' '));
  assert.deepEqual([green.ok, green.files, green.processes], [true, 5, rows.length]);
  assert.deepEqual(rows.flatMap(row => row.slice(1)).toSorted(), ['t/1.mjs', 't/2.mjs', 't/3.mjs', 't/4.mjs', 't/5.mjs']);
  assert.equal(new Set(rows.map(row => row[0])).size, rows.length);
  assert.equal((await run({ RED: '1' })).ok, false);
});
