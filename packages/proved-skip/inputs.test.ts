// SPDX-License-Identifier: MIT
// Catches: a line of the recorder read as something else than it says (an input that is dropped, or a run kept that has to run again), and a
// state that stays the same when what the command would learn has changed.
import assert from 'node:assert/strict';
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { availableParallelism, hostname, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { changedMeanwhile, readTrace, stateOf } from './inputs.ts';
import type { Input, RunShape } from './inputs.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'proved-skip-inputs-')));
after(() => { rmSync(dir, { recursive: true, force: true }); });
const open: RunShape = { sealed: false, world: false, env: {}, command: ['a', 'b'] }, sealed: RunShape = { ...open, sealed: true };
const ALWAYS = ['V the command', 'V the names'];
/** What the lines give: the inputs (without the two that are always there), then what was lost. */
const read = (run: RunShape, ...lines: string[]): [string[], readonly string[]] => {
  const { inputs, lost } = readTrace(lines.join('\n'), run), all = inputs.map((i) => i.join(' '));
  assert.deepEqual(all.slice(-2), ALWAYS);
  return [all.slice(0, -2), lost];
};

test('each kind of line is the input it names, once', () => {
  assert.deepEqual(read(open, 'O\tx\t/a', 'O\tx\t/a', 'D\tx\t/a/', 'L\tx\t/a/b/../c', 'M\t-\t/a', 'H\t-\tcpus', 'X\tx\t/bin/true'),
    [['O /a', 'D /a', 'L /a/c', 'M /a', 'H cpus', 'X /bin/true'], []]);
  assert.deepEqual(read(open, 'U\t-\t/a', 'C\t-\t/a', 'G\t-\t/a', 'R\t-\t1', 'Z\tx\t/a', 'Y\tx\t/a', '', 'half a line'), [[], []]);
  const more = readTrace('', { ...open, env: { B: '1', A: '2' } }).inputs;
  assert.deepEqual(more, [['V', 'A'], ['V', 'B'], ['V', 'the command'], ['V', 'the names']]);
});

test('what cannot be asked again is lost, in words', () => {
  assert.deepEqual(read(open, '!\t-\tdirfd', 'T\t-\tclock git', 'T\t-\tprocess number sh', 'T\t-\trandom node (crypto)'),
    [[], ['dirfd', 'reads the clock in git', 'reads the process number in sh', 'reads the random in node (crypto)']]);
  assert.deepEqual(read(open, 'O\tx\t/dev/urandom', 'O\tx\t/dev/random', 'O\tx\t/dev/null', 'O\tx\t/proc/self/maps'), [[], ['reads random bytes from /dev']]);
});

test('a server counts unless it is the run\'s own', () => {
  assert.deepEqual(read(open, 'B\t-\t80', 'P\t-\t80'), [['H loopback'], []]);
  assert.deepEqual(read(open, 'P\t-\t81'), [['H loopback'], ['a server not its own: port 81']]);
  assert.deepEqual(read(sealed, 'P\t-\t81', 'N\t-\t1.1.1.1 port 53'), [['H loopback'], []]);
  assert.deepEqual(read(open, 'N\t-\t1.1.1.1 port 53'), [[], ['another machine: 1.1.1.1 port 53']]);
  assert.deepEqual(read(open, 'Q\t-\t7 git'), [[], ['reads the process number in 7 git']]);
  assert.deepEqual([read(sealed, 'Q\t-\t7 git'), readTrace('Q\t-\t7 git', sealed).numbers], [[[], []], ['7 git']]);
  assert.deepEqual(read(open, 'K\t-\t/s', 'K\tx\t/t'), [['A /s'], ['a server not its own: /t']]);
});

test('a path the run makes is its own from then on; one that was there may not be changed', () => {
  assert.deepEqual(read(open, 'W\t-\t/n', 'O\tx\t/n', 'O\tx\t/n/in', 'O\tx\t/nn'), [['A /n', 'O /nn'], []]);
  assert.deepEqual(read(open, 'W\t-\t/n', 'M\t-\t/n/in'), [['A /n'], ['reads the clock by the times of its own file /n/in']]);
  // There its dates are fixed; an old file's count.
  assert.deepEqual(read({ ...open, world: true }, 'W\t-\t/n', 'M\t-\t/n/in', 'M\t-\t/old'), [['A /n', 'M /old'], []]);
  assert.deepEqual(read(open, 'W\tx\t/n', 'O\tx\t/n'), [['O /n'], ['changes what was there before: /n']]);
  assert.deepEqual(read(open, 'O\tx\t/tmp/a', 'O\tx\t/run/a', 'D\tx\t/proc'), [['O /tmp/a', 'O /run/a', 'D /proc'], []]);
  assert.deepEqual(read(sealed, 'O\tx\t/tmp/a', 'O\tx\t/tmp', 'O\tx\t/run/a', 'D\tx\t/proc', 'O\tx\t/tmpx', 'O\tx\t/proc'), [['O /tmpx', 'O /proc'], []]);
});

test('the state of an input changes with what the call would have learned, and with nothing else', () => {
  const f = join(dir, 'f'), d = join(dir, 'd'), l = join(dir, 'l'), state = (kind: string, p: string): string | null => stateOf([kind, p], open);
  writeFileSync(f, 'one', { mode: 0o644 }); mkdirSync(d); symlinkSync(f, l);
  const kinds = ['O', 'S', 'A', 'L', 'M'], all = (): (string | null)[] => [...kinds.map((k) => state(k, f)), state('O', d), state('L', l), state('O', l)];
  const which = (change: () => void): number[] => { const was = all(); change(); const now = all(); return was.flatMap((x, i) => x === now[i] ? [] : [i]); };
  assert.ok(all().every((x) => typeof x === 'string' && x !== '-'));
  assert.deepEqual(which(() => { /* nothing */ }), []);
  assert.deepEqual(which(() => { writeFileSync(f, 'two'); utimesSync(f, 5, 5); }), [0, 4, 7], 'other words of the same length');
  assert.deepEqual(which(() => { writeFileSync(f, 'three'); utimesSync(f, 5, 5); }), [0, 1, 3, 4, 7], 'another length');
  assert.deepEqual(which(() => { chmodSync(f, 0o600); }), [0, 1, 2, 3, 4, 7], 'another mode');
  assert.deepEqual(which(() => { utimesSync(f, 9, 9); }), [4], 'other times');
  assert.deepEqual(which(() => { linkSync(f, join(dir, 'f2')); }), [4], 'another name');
  assert.deepEqual(which(() => { writeFileSync(join(d, 'new'), ''); }), [5], 'a file more in the folder');
  assert.deepEqual(which(() => { rmSync(join(d, 'new')); mkdirSync(join(d, 'new')); }), [5], 'a folder in place of that file');
  assert.deepEqual(which(() => { unlinkSync(l); symlinkSync(join(dir, 'f2'), l); }), [6, 7], 'the link goes elsewhere');
  for (const k of kinds) assert.equal(state(k, join(dir, 'none')), '-');
  assert.equal(state('O', join(f, 'under a file')), '-');
  assert.match(String(state('S', l)), />.*f2$/);
  assert.match(String(state('A', l)), />.*f2$/);
  assert.match(String(state('L', d)), /^d\d+:\d+:\d+$/);
});

test('the command, the variables and the machine are inputs too', () => {
  const run: RunShape = { sealed: false, world: false, env: { B: '1', A: '', C: undefined }, command: ['a', 'b'] };
  const state = (...i: Input): string | null => stateOf(i, run);
  assert.deepEqual([state('V', 'the command'), state('V', 'the names')], ['["a","b"]', '["A","B"]']);
  assert.deepEqual([state('V', 'B'), state('V', 'A'), state('V', 'none')], ['=1', '=', '=']);
  assert.equal(state('H', 'cpus'), String(availableParallelism()));
  assert.equal(state('H', 'memory'), String(totalmem()));
  assert.ok(state('H', 'uname')?.includes(`${hostname()} ${release()}`));
  assert.ok(Array.isArray(JSON.parse(state('H', 'loopback') ?? '')));
  const [cards, ...tables] = JSON.parse(state('H', 'network') ?? '') as unknown[];
  assert.equal(typeof cards, 'object');
  assert.ok(tables.length === 3 && tables.every((t) => typeof t === 'string' && (process.platform !== 'linux' || t.length > 1)));
  assert.equal(state('H', 'something else'), null, 'what it does not know is no state');
});

test('a file that is not now what the run met was changed meanwhile', () => {
  const f = join(dir, 'met'), g = join(dir, 'met2');
  writeFileSync(f, 'one', { mode: 0o644 }); utimesSync(f, 5, 5);
  const met = (p: string, look = statSync): string => {
    const s = look(p, { bigint: true }), at = (ns: bigint): string => `${String(ns / 1_000_000_000n)}.${String(ns % 1_000_000_000n).padStart(9, '0')}`;
    return [(Number(s.mode) >> 12).toString(16), (Number(s.mode) & 0o7777).toString(8), s.size, at(s.mtimeNs), at(s.ctimeNs), s.ino].join(':');
  };
  const then = met(f), changed = (...lines: string[]): string[] => changedMeanwhile(readTrace(lines.join('\n'), open));
  const readBack = `O\t${then}\t${f}`, asked = `S\t${then}\t${f}`, times = `M\t-\t${f}`, folder = `S\t${met(dir)}\t${dir}`;
  assert.deepEqual(changed(readBack, asked, times, folder), []);
  assert.deepEqual(changed(`A\t-\t${g}`), []);
  writeFileSync(g, 'new');
  assert.deepEqual(changed(`A\t-\t${g}`), [g], 'it was not there');
  utimesSync(f, 6, 6);
  assert.deepEqual([changed(readBack), changed(asked), changed(asked, times), changed(folder)], [[f], [], [f], []], 'only the times are others');
  writeFileSync(f, 'longer');
  assert.deepEqual(changed(asked), [f], 'its size is another');
  const way = join(dir, 'way');
  symlinkSync(f, way);
  assert.deepEqual(changed(`L\t${met(f)}\t${way}`), [way], 'a link is not the file it leads to');
  assert.deepEqual(changed(`L\t${met(way, lstatSync)}\t${way}`), [], 'the link itself is as it was');
  assert.deepEqual(changed(`O\t${met(f)}\t${way}`), [], 'what was read through the link is the file');
  assert.deepEqual(changed(`O\t${met(way, lstatSync)}\t${way}`), [way]);
});

test('in a cage a path of the tree is asked about as it was before the run wrote there, and a change under it is seen by its date', () => {
  // Nothing is at `at`: whoever looks there, and not where the tree is seen as it was, finds nothing.
  const at = '/a tree of a cage', was = join(dir, 'was'), f = join(at, 'f'), g = join(at, 'g');
  mkdirSync(was); writeFileSync(join(was, 'f'), 'one', { mode: 0o644 });
  const cage = (start: number): RunShape => ({ ...sealed, tree: { at, was, start } }), later = Date.now() + 5000;
  const state = (kind: string, p: string): string | null => stateOf([kind, p], cage(later)), first = state('O', f);
  assert.match(first ?? '', /^f644:/);
  assert.match(state('D', at) ?? '', /^d/);
  assert.equal(state('A', g), '-');
  const met = readTrace([`O\t8:644:3:1.0:1.0:1\t${f}`, `D\t4:755:3:1.0:1.0:1\t${at}`, `W\t-\t${g}`].join('\n'), cage(later));
  assert.deepEqual(changedMeanwhile(met, cage(later)), [], 'the run cannot write there');
  assert.deepEqual(changedMeanwhile(met, cage(0)), [f, at], 'another program did');
  unlinkSync(join(was, 'f'));
  assert.deepEqual(changedMeanwhile(met, cage(later)), [f], 'it is gone');
  writeFileSync(join(was, 'f'), 'other');
  assert.notEqual(state('O', f), first);
  assert.equal(state('M', f)?.split(':').length, 6, 'sealed M omits ctimeMs and ino');
  assert.equal(stateOf(['M', join(was, 'f')], open)?.split(':').length, 8, 'unsealed M includes ctimeMs and ino');
  const linkAt = join(at, 'lnk');
  symlinkSync(join(was, 'f'), join(was, 'lnk'));
  const linkMet = readTrace(`L\t8:644:5:1.0:1.0:1\t${linkAt}`, cage(later));
  assert.deepEqual(changedMeanwhile(linkMet, cage(later)), []);
  assert.deepEqual(changedMeanwhile(linkMet, cage(0)), [linkAt]);
});
