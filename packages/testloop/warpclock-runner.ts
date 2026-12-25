// Runs test files that wait (timers, sleeps, deadlines) under WarpClock, where a wait takes no time and still has its length. Only files named in
// warpclock-runner.json: each was run both ways and said the same. Before one green under the clock is believed, the clock must turn three planted
// timing bugs red, in this very run. Where there is no such clock (anything but Linux with gcc) the files run in real time, and it is said so.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { findWarpClockSource, parseWarpDebug, prepareWarpClock, warpClockEnv } from './warpclock.ts';
import type { WarpClock } from './warpclock.ts';

export const DECLARED = 'packages/testloop/warpclock-runner.json';
/** The files that may run under the clock. A list that is not whole names none. */
export function declaredFiles(root: string): string[] {
  const at = join(root, DECLARED), read: unknown = existsSync(at) ? parseJson(readFileSync(at, 'utf8')) : null, files = isRecord(read) ? read['files'] : null;
  const isTest = (f: unknown): f is string => typeof f === 'string' && f.endsWith('.test.ts');
  if (!Array.isArray(files) || !files.every(isTest)) throw new Error(`${DECLARED}: "files" must list test files`);
  return files;
}

export interface Counts { readonly tests: number; readonly pass: number; readonly fail: number; readonly other: number }
/** What node's own summary at the end of a TAP report counts; null when it has none. `other` is what did not run: cancelled, skipped, todo. */
export function countsOf(tap: string): Counts | null {
  const n = Object.fromEntries([...tap.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)].map((m) => [m[1], Number(m[2])] as const));
  const { tests, pass, fail, cancelled, skipped, todo } = n;
  return tests === undefined || pass === undefined || fail === undefined || cancelled === undefined || skipped === undefined || todo === undefined ? null
    : { tests, pass, fail, other: cancelled + skipped + todo };
}
export interface FileRun {
  readonly green: boolean; readonly counts: Counts | null; readonly exit: number | null; readonly ms: number;
  readonly warps: number; readonly warpedMs: number; readonly out: string;
}
/** Green is: it ended with 0, it ran something, and everything it has passed. */
export const isGreen = (exit: number | null, c: Counts | null): boolean =>
  exit === 0 && c !== null && c.tests > 0 && c.pass === c.tests && c.fail === 0 && c.other === 0;

/** One test file in a node of its own, on the clock in `lib` or, with null, on the real one. */
export function runFile(root: string, file: string, lib: string | null, longest = 600_000): FileRun {
  const own = mkdtempSync(join(tmpdir(), 'siso-warp-'));
  try {
    const base: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' };
    delete base['NODE_TEST_CONTEXT']; // a node that is told it is inside a test runs nothing and ends with 0
    const env = lib === null ? base : warpClockEnv(base, lib, join(own, 'warp.shm'), { debug: true }), start = process.hrtime.bigint();
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file],
      { cwd: root, env, encoding: 'utf8', timeout: longest, killSignal: 'SIGKILL', maxBuffer: 64 << 20 });
    const ms = Number((process.hrtime.bigint() - start) / 1_000_000n), out = r.stdout + r.stderr;
    const counts = countsOf(r.stdout), { warps, totalWarpedMs } = parseWarpDebug(out);
    return { green: isGreen(r.status, counts), counts, exit: r.status, ms, warps, warpedMs: totalWarpedMs, out };
  } finally { rmSync(own, { recursive: true, force: true }); }
}

/** Three bugs that only time shows, and one wait that is right: a clock that lets a bug through, or fails what is right, is not used. */
export const PLANTED = `import assert from 'node:assert/strict';
import { test } from 'node:test';
const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });
test('right: a wait has its whole length', async () => { const t = performance.now(); await wait(1500); assert.ok(performance.now() - t >= 1499); });
test('planted: the deadline is shorter than the work', async () => {
  assert.equal(await Promise.race([wait(2000).then(() => 'work'), wait(500).then(() => 'deadline')]), 'work');
});
test('planted: two timers in the wrong order', async () => {
  const order = [];
  await Promise.all([wait(1200).then(() => order.push('first')), wait(300).then(() => order.push('second'))]);
  assert.deepEqual(order, ['first', 'second']);
});
test('planted: no pause between two tries', async () => { const t = performance.now(); await wait(20); assert.ok(performance.now() - t >= 500); });
`;
/** Why the clock in `lib` may not be believed; null when it turned each planted bug red, and nothing else, and time really was skipped. */
export function distrust(run: Pick<FileRun, 'exit' | 'counts' | 'warps' | 'out'>): string | null {
  const red = [...run.out.matchAll(/^not ok \d+ - (.*)$/gm)].map((m) => m[1] ?? ''), { counts } = run;
  if (counts === null || counts.tests !== 4 || counts.other !== 0) return `the planted timing bugs did not all run (exit ${String(run.exit)})`;
  if (red.length !== 3 || !red.every((n) => n.startsWith('planted: ')) || counts.fail !== 3 || run.exit !== 1) {
    return `under the clock ${String(red.length)} of 3 planted timing bugs were red: ${red.join('; ')}`;
  }
  return run.warps < 1 ? 'the clock never moved' : null;
}
/** The clock, built and shown to catch the planted bugs, or why there is none. */
export function trustedClock(root: string, buildDir: string, platform: NodeJS.Platform = process.platform, run = runFile): WarpClock {
  const source = findWarpClockSource(root);
  if (source === null) return { error: 'warpclock.c is not here' };
  const clock = prepareWarpClock(source, buildDir, platform);
  if ('error' in clock) return clock;
  const dir = mkdtempSync(join(tmpdir(), 'siso-warp-planted-'));
  try {
    writeFileSync(join(dir, 'planted.test.mjs'), PLANTED);
    const no = distrust(run(dir, 'planted.test.mjs', clock.lib));
    return no === null ? clock : { error: no };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export interface WarpOptions {
  /** Real time is no answer: without the clock nothing runs. */
  readonly requireWarp?: boolean;
  /** Runs each file both ways, declared or not; red where the two differ. This is how a file earns its line in warpclock-runner.json. */
  readonly compare?: boolean;
  readonly clock?: WarpClock;
  readonly run?: typeof runFile;
  readonly say?: (line: string) => void;
}
const told = ({ green, counts, ms }: FileRun): string =>
  `${green ? 'green' : 'RED'} ${counts === null ? 'no summary' : `${String(counts.pass)}/${String(counts.tests)}`} in ${String(ms)} ms`;
/** Runs the files (all that are declared, when none is named). 0: all green; 1: one was red, or differed; 2: it could not be asked. */
export function warpTest(root: string, named: readonly string[], opts: WarpOptions = {}): 0 | 1 | 2 {
  const { requireWarp = false, compare = false, clock, run = runFile, say = () => {} } = opts;
  const declared = declaredFiles(root), files = named.length === 0 ? declared : named;
  const missing = files.filter((f) => !existsSync(join(root, f))), unknown = compare ? [] : files.filter((f) => !declared.includes(f));
  if (files.length === 0 || missing.length > 0 || unknown.length > 0) {
    say(files.length === 0 ? 'no file is declared, so nothing ran' : missing.length > 0 ? `not there: ${missing.join(' ')}`
      : `not declared in ${DECLARED} (run it with --compare first): ${unknown.join(' ')}`);
    return 2;
  }
  const has = clock ?? trustedClock(root, join(root, '.out', 'warpclock')), lib = 'lib' in has ? has.lib : null;
  if ('error' in has) {
    say(`no virtual clock: ${has.error}`);
    if (requireWarp || compare) return 2;
    say('running in real time');
  }
  let bad = 0;
  for (const file of files) {
    const real = compare || lib === null ? run(root, file, null) : null, warped = lib === null ? null : run(root, file, lib);
    const last = warped ?? real, same = real === null || warped === null || (real.green === warped.green && real.counts?.tests === warped.counts?.tests);
    if (last?.green !== true || !same || real?.green === false) { bad++; if (last !== null && !last.green) say(last.out.trimEnd()); }
    say([file, ...real === null ? [] : [`real ${told(real)}`],
      ...warped === null ? [] : [`warped ${told(warped)} (${String(warped.warps)} warps, ${warped.warpedMs.toFixed(0)} ms skipped)`],
      ...same ? [] : ['THE TWO DIFFER']].join('  '));
  }
  return bad === 0 ? 0 : 1;
}
