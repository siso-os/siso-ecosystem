// Catches: a green that nothing earned (no test ran, one was skipped, the clock hid a timing bug or never moved), a file that runs under the clock
// without having been compared, a difference between the two clocks that is not said, and a machine without the clock that says it had one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { countsOf, declaredFiles, DECLARED, distrust, isGreen, PLANTED, runFile, trustedClock, warpTest } from './warpclock-runner.ts';
import type { FileRun, WarpOptions } from './warpclock-runner.ts';

const REPO = join(import.meta.dirname, '..', '..'), linux = process.platform === 'linux', LIB = { lib: '/x/warpclock.so' };
const WAITS = `import assert from 'node:assert/strict';
import { test } from 'node:test';
test('waits', async () => { const t = performance.now(); await new Promise((r) => { setTimeout(r, WAIT); }); assert.ok(performance.now() - t >= WAIT - 1); });
`;
/** A tree with a list of files that may run under the clock, and the files. */
function tree(t: TestContext, files: Readonly<Record<string, string>>, declared: unknown = Object.keys(files)): string {
  const root = makeTmp(t, 'warp-run');
  mkdirSync(join(root, 'packages', 'testloop'), { recursive: true });
  writeFileSync(join(root, DECLARED), JSON.stringify({ files: declared }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  return root;
}
const summary = (tests: number, pass: number, fail: number, skipped = 0): string =>
  `# tests ${tests}\n# pass ${pass}\n# fail ${fail}\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n`;
const said = (tests: number, fail = 0, change: Partial<FileRun> = {}): FileRun => ({
  green: fail === 0, counts: { tests, pass: tests - fail, fail, other: 0 }, exit: fail === 0 ? 0 : 1, ms: 10, warps: 3, warpedMs: 1500,
  out: 'its own report', ...change });
function ask(root: string, files: readonly string[], opts: WarpOptions): { code: number; lines: string[] } {
  const lines: string[] = [], code = warpTest(root, files, { ...opts, say: (l) => { lines.push(l); } });
  return { code, lines };
}

test('green is: it ended with 0, it ran something, and all of it passed', () => {
  assert.deepEqual(countsOf(`${summary(1, 1, 0)}noise\n${summary(4, 2, 1, 1)}`), { tests: 4, pass: 2, fail: 1, other: 1 }, 'the last summary is the whole one');
  for (const cut of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) assert.equal(countsOf(summary(1, 1, 0).replace(`# ${cut} `, '# x ')), null, cut);
  const green = (exit: number | null, tap: string): boolean => isGreen(exit, countsOf(tap));
  assert.deepEqual([green(0, summary(2, 2, 0)), green(1, summary(2, 2, 0)), green(null, summary(2, 2, 0)), green(0, ''), green(0, summary(0, 0, 0)),
    green(0, summary(2, 1, 1)), green(0, summary(2, 1, 0, 1)), green(0, summary(1, 1, 0, 1))], [true, false, false, false, false, false, false, false]);
});

test('a clock is believed only when each planted timing bug is red under it, nothing else is, and it moved', () => {
  const bugs = ['the deadline is shorter than the work', 'two timers in the wrong order', 'no pause between two tries']
    .map((b, i) => `not ok ${i + 2} - planted: ${b}\n`);
  const run = (out: string, change: Partial<FileRun> = {}): FileRun => said(4, 3, { out, ...change });
  assert.equal(distrust(run(bugs.join(''))), null);
  assert.equal(distrust(run(bugs.join(''), { warps: 0 })), 'the clock never moved');
  for (const [i, bug] of bugs.entries()) {
    const missed = run(bugs.toSpliced(i, 1).join(''), { counts: { tests: 4, pass: 2, fail: 2, other: 0 } });
    assert.match(distrust(missed) ?? '', /^under the clock 2 of 3 planted timing bugs were red/, bug);
  }
  assert.match(distrust(run(`not ok 1 - right: a wait has its whole length\n${bugs.slice(1).join('')}`)) ?? '', /were red: right: a wait/);
  assert.match(distrust(run(bugs.join(''), { exit: 0 })) ?? '', /^under the clock/);
  assert.match(distrust(run(bugs.join(''), { counts: null, exit: null })) ?? '', /did not all run \(exit null\)/);
  assert.match(distrust(run(bugs.join(''), { counts: { tests: 3, pass: 0, fail: 3, other: 0 } })) ?? '', /did not all run/);
  assert.match(distrust(run(bugs.join(''), { counts: { tests: 4, pass: 0, fail: 3, other: 1 } })) ?? '', /did not all run/);
});

test('the planted bugs are bugs: in real time node turns the same three red', (t) => {
  const root = makeTmp(t, 'warp-planted');
  writeFileSync(join(root, 'planted.test.mjs'), PLANTED);
  const real = runFile(root, 'planted.test.mjs', null);
  assert.equal(distrust({ ...real, warps: 1 }), null, real.out);
  assert.equal(real.warps, 0);
});

test('only a declared file runs, and one that is missing or a list that is not whole runs nothing', (t) => {
  const root = tree(t, { 'a.test.ts': '', 'b.test.ts': '' }, ['a.test.ts', 'gone.test.ts']), ran: string[] = [];
  const run: typeof runFile = (_, file) => { ran.push(file); return said(1); };
  assert.deepEqual(ask(root, ['a.test.ts', 'b.test.ts'], { clock: LIB, run }),
    { code: 2, lines: [`not declared in ${DECLARED} (run it with --compare first): b.test.ts`] });
  assert.deepEqual(ask(root, [], { clock: LIB, run }), { code: 2, lines: ['not there: gone.test.ts'] });
  assert.deepEqual(ask(tree(t, {}), [], { clock: LIB, run }), { code: 2, lines: ['no file is declared, so nothing ran'] });
  assert.deepEqual(ran, []);
  for (const bad of ['a.test.ts', [1], ['a.ts'], null]) assert.throws(() => declaredFiles(tree(t, {}, bad)), /must list test files/);
  assert.throws(() => declaredFiles(makeTmp(t, 'warp-empty')), /must list test files/);
  assert.equal(ask(root, ['a.test.ts'], { clock: LIB, run }).code, 0);
  assert.deepEqual(ran, ['a.test.ts']);
});

test('one red file is red whatever the others say, and its own report is shown', (t) => {
  const root = tree(t, { 'a.test.ts': '', 'b.test.ts': '' }), libs: (string | null)[] = [];
  const run: typeof runFile = (_, file, lib) => { libs.push(lib); return file === 'a.test.ts' ? said(2, 1) : said(3); };
  assert.deepEqual(ask(root, [], { clock: LIB, run }), { code: 1, lines: ['its own report', 'a.test.ts  warped RED 1/2 in 10 ms (3 warps, 1500 ms skipped)',
    'b.test.ts  warped green 3/3 in 10 ms (3 warps, 1500 ms skipped)'] });
  assert.deepEqual(libs, [LIB.lib, LIB.lib], 'under the clock only');
});

test('--compare runs any file both ways and is red when the two do not say the same', (t) => {
  const root = tree(t, { 'a.test.ts': '' }, []), both = (real: FileRun, warped: FileRun): { code: number; differ: boolean } => {
    const { code, lines } = ask(root, ['a.test.ts'], { clock: LIB, compare: true, run: (_, __, lib) => lib === null ? real : warped });
    return { code, differ: lines.some((l) => l.endsWith('THE TWO DIFFER')) };
  };
  assert.deepEqual(both(said(2), said(2)), { code: 0, differ: false });
  assert.deepEqual(both(said(2), said(2, 1)), { code: 1, differ: true });
  assert.deepEqual(both(said(2, 1), said(2)), { code: 1, differ: true }, 'the clock hid a red');
  assert.deepEqual(both(said(2), said(1)), { code: 1, differ: true }, 'a test did not run');
  assert.deepEqual(both(said(2, 1), said(2, 1)), { code: 1, differ: false });
});

test('without the clock the files run in real time and it is said, or nothing runs when the clock was asked for', (t) => {
  const root = tree(t, { 'a.test.ts': '' }), libs: (string | null)[] = [], clock = { error: 'none here' };
  const run: typeof runFile = (_, __, lib) => { libs.push(lib); return said(1); };
  assert.deepEqual(ask(root, [], { clock, run }),
    { code: 0, lines: ['no virtual clock: none here', 'running in real time', 'a.test.ts  real green 1/1 in 10 ms'] });
  assert.equal(ask(root, [], { clock, run: () => said(1, 1) }).code, 1);
  for (const opts of [{ requireWarp: true }, { compare: true }]) {
    assert.deepEqual(ask(root, ['a.test.ts'], { clock, run, ...opts }), { code: 2, lines: ['no virtual clock: none here'] });
  }
  assert.deepEqual(libs, [null]);
});

test('here, for real: a file that waits 3 seconds, and a clock that is refused when it hides a planted bug', (t) => {
  const waits = WAITS.replaceAll('WAIT', linux ? '3000' : '30'), late = WAITS.replace('WAIT', '20').replace('WAIT', '400');
  const root = tree(t, { 'waits.test.ts': waits, 'late.test.ts': late }), build = join(root, 'build');
  assert.deepEqual(trustedClock(REPO, build, 'darwin'), { error: 'warpclock needs Linux (this is darwin)' });
  const clock = trustedClock(REPO, build);
  assert.equal('lib' in clock, linux, JSON.stringify(clock));
  const got = ask(root, ['waits.test.ts'], { clock });
  assert.equal(got.code, 0, got.lines.join('\n'));
  assert.equal(ask(root, ['late.test.ts'], { clock }).code, 1, 'a wait that is too short is red on either clock');
  if (!linux) { assert.deepEqual(got.lines.slice(0, 2), ['no virtual clock: warpclock needs Linux (this is darwin)', 'running in real time']); return; }
  assert.match(got.lines.join('\n'), /^waits\.test\.ts {2}warped green 1\/1 in \d+ ms \([1-9]\d* warps, [1-9]\d+ ms skipped\)$/);
  assert.equal(ask(root, ['waits.test.ts'], { clock, compare: true }).code, 0);
  assert.deepEqual(trustedClock(REPO, build, 'linux', () => said(4, 0, { exit: 0 })), { error: 'under the clock 0 of 3 planted timing bugs were red: ' });
});

test('siso-warp-test: what is not asked right ends with 2', (t) => {
  const bin = join(import.meta.dirname, 'bin', 'siso-warp-test.ts'), cwd = tree(t, { 'a.test.ts': '' }, []);
  const ends = (...args: string[]): (number | string | null)[] => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8' });
    return [r.status, r.stdout.split('\n')[0] ?? ''];
  };
  assert.deepEqual(ends(), [2, 'no file is declared, so nothing ran']);
  assert.deepEqual(ends('a.test.ts'), [2, `not declared in ${DECLARED} (run it with --compare first): a.test.ts`]);
  assert.equal(ends('--fast')[0], 2);
  assert.ok(declaredFiles(REPO).every((f) => existsSync(join(REPO, f))), 'each declared file is there');
});
