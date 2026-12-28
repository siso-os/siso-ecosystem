// SPDX-License-Identifier: MIT
// Catches: a pass that is admitted for a skip although its verdict rests on how long something took, one that is admitted on fewer worlds than
// four or on worlds that were not sped up, and an admission that stands after what it rests on has changed. All but one run without a cage: the
// clocks are ready.ts's own, told their speed as the recorder tells it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Input, RunShape } from './inputs.ts';
import { sha256, stateOf } from './inputs.ts';
import { keep, keptIn, notAdmitted } from './kept.ts';
import { cageOf, certify, saidSince } from './worlds.ts';
import type { Certified, Said } from './worlds.ts';
import { refusals, WORLDS } from './worlds.core.ts';
import type { World, WorldRun } from './worlds.core.ts';

const dir = mkdtempSync(join(tmpdir(), 'proved-skip-worlds-')), store = join(dir, 'store'), read = join(dir, 'read'), more = join(dir, 'more');
after(() => { rmSync(dir, { recursive: true, force: true }); });
const [STILL, OTHER, ELAPSED, DATED] = WORLDS, shape: RunShape = { sealed: false, world: true, env: {}, command: ['x'] };
const name = ({ world, cage }: World): string => `${world} ${cage}`;

// The clock of a cage, without the cage: what the recorder would answer to ready.ts, and node with ready.ts in front.
const teller = join(dir, 'teller.cjs'), HOOK = fileURLToPath(new URL('./ready.ts', import.meta.url));
writeFileSync(teller, `const fs = require('fs'), { existsSync, readlinkSync } = fs;
fs.readlinkSync = (p, o) => p === '/.proved-skip/seed' ? process.env.SEED : p === '/.proved-skip/cage' ? process.env.CAGE : readlinkSync(p, o);
fs.existsSync = (p) => String(p).startsWith('/.proved-skip/') ? false : existsSync(p);`);
function exitIn({ world, cage }: World, code: string): number | null {
  const [second = '', seed = ''] = world.split('-'), [, elapsed = '', date = ''] = cage.split('-');
  const env = { PATH: process.env['PATH'], TZ: 'UTC', SEED: seed, CAGE: `${elapsed}-${date}-${second}` };
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--require', teller, '--require', HOOK, '-e', code], { cwd: dir, env }).status;
}
/** Certifies `code`, each run kept as the shadow keeps it. Says the exit in each world, and what came of it. */
function certified(code: string): { exits: (number | null)[]; cacheable: boolean; why: readonly string[]; stands: readonly string[] } {
  const exits: (number | null)[] = [], inputs: Input[] = [['V', 'the command']], keyOf = (w: World): string => sha256(name(w) + code);
  const { cacheable, why } = certify(store, (world) => {
    const exit = exitIn(world, code), key = keyOf(world);
    exits.push(exit);
    if (exit === 0) keep(store, key, inputs, inputs.map((i) => stateOf(i, shape)));
    return { exit: exit ?? 1, apart: false, lost: exit === 0 ? [] : [`it ended with ${String(exit)}`], key };
  });
  const kept = keptIn(store, keyOf(STILL));
  return { exits, cacheable, why, stands: kept === null ? ['no pass is kept'] : notAdmitted(store, keyOf(STILL), kept, shape) };
}

test('PLANTED: a check that something took under 50 ms is green here and refused, whichever clock it looks at', () => {
  const NEVER = 'not shown to be green where the clock is sped up', red = (w: World): string => `red in ${name(w)} (it ended with 1)`;
  for (const [what, code, where, exits] of [
    ['performance.now', 'const t = performance.now(); JSON.stringify([1]); if (performance.now() - t >= 50) process.exit(1)', ELAPSED, [0, 0, 1, 0]],
    ['hrtime', 'const t = process.hrtime.bigint(); JSON.stringify([1]); if (process.hrtime.bigint() - t >= 50000000n) process.exit(1)', ELAPSED, [0, 0, 1, 0]],
    ['a wait', 'const t = performance.now(); setTimeout(() => { if (performance.now() - t >= 50) process.exit(1); }, 5)', ELAPSED, [0, 0, 1, 0]],
    ['Date.now', 'const t = Date.now(); JSON.stringify([1]); if (Date.now() - t >= 50) process.exit(1)', DATED, [0, 0, 0, 1]],
  ] as const) {
    const got = certified(code);
    assert.deepEqual(got.exits, exits, what);
    assert.equal(got.cacheable, false, what);
    assert.ok(got.why.includes(red(where)), `${what}: ${got.why.join('; ')}`);
    assert.deepEqual(got.stands, [NEVER], `${what}: its pass is kept, and answers nothing`);
  }
});

test('one that looks at the clock and does not rest on it is admitted, and one of another date is not', () => {
  const calm = certified('const t = performance.now(), d = Date.now(); if (performance.now() < t || Date.now() < d) process.exit(1)');
  assert.deepEqual(calm, { exits: [0, 0, 0, 0], cacheable: true, why: [], stands: [] });
  const dated = certified('if (new Date().getFullYear() !== 2025) process.exit(1)');
  assert.deepEqual([dated.exits, dated.cacheable], [[0, 1, 0, 0], false]);
});

const ran = (w: World, change: Partial<WorldRun> = {}): WorldRun => ({ ...w, exit: 0, apart: false, lost: [], saw: new Map([['O\t/a', 'one']]), ...change });
const rest = [ran(OTHER), ran(ELAPSED), ran(DATED)];

test('the rule: all four worlds, green, whole, on the same files, and as fast as they say', () => {
  assert.deepEqual(refusals(ran(STILL), rest), []);
  assert.deepEqual(refusals(ran(STILL), rest.toReversed()), []);
  assert.deepEqual(refusals(ran(STILL), []), ['not run where elapsed time is sped up', 'not run where the date is sped up',
    'not run on another date, with another seed and other process numbers']);
  // Without one of them, or with the still one in its place.
  const all = ['on another date, with another seed and other process numbers', 'where elapsed time is sped up', 'where the date is sped up'];
  for (const [i, missing] of all.entries()) {
    assert.deepEqual(refusals(ran(STILL), rest.toSpliced(i, 1)), [`not run ${missing}`]);
    assert.deepEqual(refusals(ran(STILL), rest.toSpliced(i, 1, ran(STILL))), [`not run ${missing}`]);
  }
  // A world counts by the speed it ran at: one microsecond less is not sped up, both at once say nothing of each alone, and no speed is no world.
  const cages = (cage: string): string[] => refusals(ran(STILL), [ran(OTHER), ran({ world: STILL.world, cage }), ran(DATED)]);
  for (const cage of ['1000-9999999-1', '1000-1-1', '1000-10000000-10000000', '1000-10000000-2', '1000-10000000', '', '1000--1']) {
    assert.deepEqual(cages(cage), ['not run where elapsed time is sped up'], cage);
  }
  assert.deepEqual(cages('1000-60000000-0'), []);
  for (const other of [{ world: '1800000000-a', cage: OTHER.cage }, { world: '1766534400-b', cage: OTHER.cage }, { world: OTHER.world, cage: STILL.cage }]) {
    assert.deepEqual(refusals(ran(STILL), [ran(other), ran(ELAPSED), ran(DATED)]), ['not run on another date, with another seed and other process numbers']);
  }
  // What is kept is a pass of a still clock.
  for (const own of [ELAPSED, DATED, { world: STILL.world, cage: '' }, { world: '', cage: STILL.cage }]) {
    assert.match(refusals(ran(own), [...rest, ran(ELAPSED)])[0] ?? '', /^the pass to keep is not of a cage with a still clock/);
  }
});

test('the rule: one run that is red, lost sight of something, differs from the proved program or saw other files refuses it', () => {
  for (const [change, want] of [
    [{ exit: 3 }, 'red in WHERE (it ended with 3)'], [{ apart: true }, 'the proved program and the plain code differ WHERE'],
    [{ lost: ['another machine: 1.1.1.1', 'b'] }, 'not kept WHERE: another machine: 1.1.1.1'], [{ saw: null }, 'not kept WHERE: no pass was written down'],
  ] as const) {
    for (const at of [0, 1, 2, 3]) {
      const world = WORLDS[at] ?? STILL, all = WORLDS.map((w, i) => ran(w, i === at ? change : {})), [first = ran(STILL), ...others] = all;
      assert.deepEqual(refusals(first, others), [want.replace('in WHERE', 'WHERE').replace('WHERE', `in ${name(world)}`)]);
    }
  }
  const moved = refusals(ran(STILL), [ran(OTHER), ran(ELAPSED, { saw: new Map([['O\t/a', 'two'], ['O\t/b', 'x']]) }), ran(DATED)]);
  assert.deepEqual(moved, ['changed between the worlds: O /a']);
});

/** The four runs of a command that reads `read`, and `more` too where time is sped up. */
const four = (key: string, change: (world: World) => Partial<NonNullable<Said>> | null = () => ({})): ReturnType<typeof certify> => certify(store, (world) => {
  const said = change(world), own = `${key}-${String(WORLDS.indexOf(world))}`;
    const inputs: Input[] = [['O', read], ...world === ELAPSED ? [['O', more] as const] : []];
  keep(store, own, inputs, inputs.map((i) => stateOf(i, shape)));
  return said === null ? null : { exit: 0, apart: false, lost: [], key: own, ...said };
});

test('an admission is of one pass, falls with what any world had looked at, and is gone when it is asked again and refused', () => {
  writeFileSync(read, 'a'); writeFileSync(more, 'a');
  const why = (key = 'k-0'): string[] => { const kept = keptIn(store, key); return kept === null ? ['none'] : notAdmitted(store, key, kept, shape); };
  assert.deepEqual([four('k'), why()], [{ cacheable: true, why: [], exit: 0 }, []]);
  assert.deepEqual(why('k-1'), ['not shown to be green where the clock is sped up'], 'only the first world has it');
  writeFileSync(more, 'b'); // the kept run never looked at it, but the one where time flies was green on what it was
  assert.deepEqual(why(), [`O ${more} (seen in another world)`]);
  rmSync(more);
  assert.deepEqual(why(), [`O ${more} (seen in another world)`]);
  writeFileSync(more, 'a');
  assert.deepEqual(why(), []);
  writeFileSync(read, 'b');
  keep(store, 'k-0', [['O', read]], [stateOf(['O', read], shape)]);
  assert.deepEqual(why(), ['another pass than this one was shown to be green where the clock is sped up']);
  // A world that says nothing is a world that did not run, and the admission of before is gone with it.
  writeFileSync(read, 'a');
  assert.deepEqual([four('k').cacheable, why()], [true, []]);
  assert.deepEqual(four('k', (w) => w === DATED ? null : {}).why,
    [`red in ${name(DATED)} (it ended with 1)`, `not kept in ${name(DATED)}: the run said nothing`]);
  assert.deepEqual(why(), ['not shown to be green where the clock is sped up']);
  assert.deepEqual(four('k', () => null).exit, 1);
  assert.deepEqual(four('k', (w) => w === STILL ? { key: 'not-there' } : {}).why, [`not kept in ${name(STILL)}: no pass was written down`]);
  // A file that is not whole answers nothing.
  assert.equal(four('k').cacheable, true);
  const file = join(store, 'k-0.admitted.json'), text = readFileSync(file, 'utf8');
  for (const broken of [text.slice(0, -9), '[]', '{}', text.replace(/"record":"..../, '"record":"'), text.replace('"O"', '1')]) {
    writeFileSync(file, broken);
    assert.deepEqual(why(), ['not shown to be green where the clock is sped up'], broken.slice(0, 40));
  }
});

test('what a run said is the one new line of its command and its world', () => {
  const at = join(dir, 'said'), said = { exit: 0, apart: false, lost: ['a'], key: 'k' };
  const line = (change: Readonly<Record<string, unknown>> = {}): string => `${JSON.stringify({ command: ['c'], ...STILL, ...said, ...change })}\n`;
  const file = join(store, 'said.jsonl'), since = (before: number): Said => saidSince(store, ['c'], STILL, before);
  assert.equal(existsSync(at), false);
  assert.equal(since(0), null);
  writeFileSync(file, line({ command: ['d'] }) + line({ cage: ELAPSED.cage }) + line({ world: OTHER.world }));
  assert.equal(since(0), null);
  appendFileSync(file, line());
  assert.deepEqual([since(0), since(1)], [said, null]);
  appendFileSync(file, line({ exit: null }));
  assert.deepEqual([since(0), since(1)], [null, null], 'two lines, or one that is not whole');
});

// Elapsed time in a program other than node, asked twice by one, and the date, asked once by each of two: what took no time takes long in its world.
const TOOK = `#include <time.h>
int main(void) { struct timespec a, b; clock_gettime(CLOCK_MONOTONIC, &a); clock_gettime(CLOCK_MONOTONIC, &b);
  return (b.tv_sec - a.tv_sec) * 1000000000L + b.tv_nsec - a.tv_nsec >= 50000000L; }
`;
/** How three checks end in real cages, made beside /tmp: a cage has one of its own, so nothing in /tmp can be in it. */
function inRealCages(): { took: unknown[]; twoDates: unknown[]; calm: Certified } {
  const own = join(homedir(), '.cache');
  mkdirSync(own, { recursive: true });
  const at = mkdtempSync(join(own, 'siso-worlds-')), tree = join(at, 'tree'), kept = join(at, 'kept');
  try {
    for (const d of [tree, kept]) mkdirSync(d);
    writeFileSync(join(tree, 'took.c'), TOOK);
    writeFileSync(join(tree, 'calm.txt'), 'calm\n');
    spawnSync('gcc', ['-o', join(tree, 'took'), join(tree, 'took.c')]);
    const exits = (worlds: readonly World[], ...command: string[]): unknown[] => worlds.map((w) => cageOf(kept, tree, command)?.(w)?.exit);
    return {
      took: exits([STILL, ELAPSED], './took'),
      twoDates: exits([STILL, DATED], 'sh', '-c', 'a=$(date +%s%N); b=$(date +%s%N); [ $((b - a)) -lt 50000000 ]'),
      calm: certify(kept, cageOf(kept, tree, ['grep', '-q', 'calm', 'calm.txt']) ?? (() => null)),
    };
  } finally { rmSync(at, { recursive: true, force: true }); }
}
const namespaces = process.platform === 'linux' && spawnSync('unshare', ['--user', '--map-root-user', '--mount', 'true']).status === 0;
test('in real cages: PLANTED checks under 50 ms in a compiled program and between two of them are refused, and a calm one is admitted', () => {
  assert.equal(certify(store, cageOf(store, dir, ['true']) ?? (() => null)).cacheable, false, 'no cage around a folder in /tmp, so nothing is admitted');
  // Where this code is itself a copy in /tmp (diff-mutants makes one) no cage has it.
  if (namespaces && !HOOK.startsWith('/tmp/')) {
    assert.deepEqual(inRealCages(), { took: [0, 1], twoDates: [0, 1], calm: { cacheable: true, why: [], exit: 0 } });
  }
});

test('where no cage can be made nothing is run and nothing is admitted', () => {
  if (!namespaces) assert.equal(cageOf(store, dir, ['true']), null);
  const bin = fileURLToPath(new URL('./bin/siso-proved-worlds.ts', import.meta.url));
  const ask = (...args: string[]): (number | null | string)[] => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8' });
    return [r.status, r.stderr.split('\n')[0] ?? ''];
  };
  for (const bad of [[], ['store'], ['store', '--'], ['store', 'true', 'x']]) assert.deepEqual(ask(...bad), [2, 'siso-proved-worlds <store> -- <command...>']);
  const none = 'siso-proved-worlds: a cage needs Linux, gcc, bwrap and user namespaces; nothing is admitted';
  if (!namespaces) assert.deepEqual(ask('store', '--', 'true'), [2, none]);
});
