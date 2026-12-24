// The rules of the two races, on trees that are held in memory and with a checker of twenty lines: no program starts.
// race.test.ts runs the same rules with real files, real git and Microsoft's compiler.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { randomEdits, type World } from './edits.ts';
import { dice, kindsOf } from './kinds.ts';
import { ends, shortOfMemory, type Resident } from './memory.ts';
import type { Run } from './race.api.ts';
import { CANNOT, twoTrees } from './two-trees.ts';

type Files = Map<string, string>;
/** A toy of a type checker: names that are not there, and text where a number must be. */
function errorsOf(files: Files): string[] {
  const all: string[] = [];
  for (const [f, text] of files) {
    if (/: number = '/.test(text)) all.push(`${f}(1,1): error TS2322: text`);
    for (const [, names = '', path = ''] of text.matchAll(/import \{ ([^}]*) \} from '\.\/([^']+)'/g)) {
      const from = files.get(join(f, '..', path));
      if (from === undefined) all.push(`${f}(1,1): error TS2307: ${path}`);
      for (const name of from === undefined ? [] : names.split(', ')) {
        if (!new RegExp(`export \\w+ ${name}\\b`).test(from ?? '')) all.push(`${f}(1,1): error TS2305: ${name}`);
        if (text.includes(`: number = ${name};`) && from?.includes(`export const ${name} = '`)) all.push(`${f}(1,1): error TS2322: ${name}`);
      }
    }
  }
  return all.toSorted();
}

/** `hub` has 8 users, `seven` has 7: only the first counts as a file that many others import. */
const START: Readonly<Record<string, string>> = {
  'src/hub.ts': 'export const hub = 10;\n\nexport function half(n: number): number {\n  return n / 2;\n}\n',
  'src/seven.ts': 'export const seven = 7;\n',
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`src/u${i}.ts`,
    `import { hub } from './hub.ts';\n${i < 7 ? "import { seven } from './seven.ts';\n" : ''}export const u${i}: number = hub;\n`])),
};
type Lie = 'none' | 'leaves out' | 'makes up' | 'mixes trees' | 'keeps old';
/** Trees on a disk that is a map. The checker knows only what it was told: its own copy of a tree changes by `at`, `edit` and `drop`. */
function world(trees: readonly string[], lie: Lie = 'none', start = START) {
  const disk: Files = new Map(trees.flatMap((t) => Object.entries(start).map(([f, text]) => [`${t}/${f}`, text])));
  const two = { ...start, 'src/u0.ts': "export const u0: number = 'x';\n", 'src/new.ts': 'export const fresh = 1;\n' };
  const commits: Record<string, Readonly<Record<string, string>>> = { one: start, two }, known = new Map<string, Files>();
  const heads = new Map(trees.map((t, i) => [t, i === 0 ? 'one' : 'two'])), asked: string[] = [], said: string[] = [];
  const now = (tree: string): Files => {
    const own = [...disk].filter(([p]) => p.startsWith(`${tree}/`));
    return new Map(own.map(([p, text]) => [p.slice(tree.length + 1), text]));
  };
  /** The files of a tree that are not as in its commit. */
  const changed = (tree: string): number => {
    const have = now(tree), was = commits[heads.get(tree) ?? ''] ?? {};
    return new Set([...have.keys(), ...Object.keys(was)].filter((f) => have.get(f) !== was[f])).size;
  };
  let at = '', open = 0, edits = 0, quit = 0;
  const checkout = (tree: string, to: string): void => {
    for (const f of now(tree).keys()) disk.delete(`${tree}/${f}`);
    for (const [f, text] of Object.entries(commits[to] ?? {})) disk.set(`${tree}/${f}`, text);
    heads.set(tree, to);
  };
  for (const [tree, head] of heads) checkout(tree, head);
  const set = (files: Files | undefined, f: string, text: string | null | undefined): void => {
    if (text === null || text === undefined) files?.delete(f); else files?.set(f, text);
  };
  const w: World = {
    line: () => Promise.resolve('ready\n'),
    ask: (question) => {
      asked.push(question);
      const [verb = '', ...of] = question.split(' ');
      if (verb === 'drop') known.delete(of[0] ?? '');
      if (verb === 'at') { at = of[0] ?? ''; known.set(at, known.get(at) ?? now(at)); }
      if (verb === 'edit') edits += 1;
      if (verb === 'edit' && lie !== 'keeps old') for (const f of of) set(known.get(at), f, disk.get(`${at}/${f}`));
      open = Math.max(open, ...trees.map(changed));
      return Promise.resolve(`${verb} ${edits * 7 % 24}.5 ms\n`);
    },
    errors: () => {
      const right = errorsOf(known.get(lie === 'mixes trees' ? trees[0] ?? '' : at) ?? new Map());
      if (lie === 'leaves out') return Promise.resolve(right.slice(1));
      return Promise.resolve(lie === 'makes up' ? [...right, ...Array.from({ length: 9 }, (_, i) => `z${i}`)] : right);
    },
    quit: () => { quit += 1; },
    truth: (tree) => Promise.resolve(errorsOf(now(tree))),
    files: (tree) => Promise.resolve([...[...now(tree).keys(), 'node_modules/a.d.ts', '.cache/b.ts'].map((f) => `/box/${tree}/${f}`), '/lib/lib.d.ts', '']),
    git: (tree, verb, ...rest) => {
      assert.ok(trees.length > 1, 'one tree alone need not be a git tree');
      if (verb === 'checkout') checkout(tree, rest.at(-1) ?? '');
      return Promise.resolve({ 'rev-parse': heads.get(tree) ?? '', diff: 'README.md\nsrc/u0.ts\nsrc/new.ts' }[verb] ?? '');
    },
    read: (path) => disk.get(path) ?? assert.fail(path), has: (path) => disk.has(path), write: (path, text) => { set(disk, path, text); },
    say: (text) => { said.push(text); },
  };
  const count = (verb: string): number => asked.filter((q) => q.startsWith(verb)).length;
  return { w, said, count, seen: () => ({ open, quit, left: trees.map(changed) }) };
}
/** What a race said, a line for each row: tree, errors, kind, file. The checker's own line is left out: it is the number of the question. */
const rows = (said: readonly string[]): string[] => said.filter((l) => l.includes('"errors"')).map((l) => {
  const { tree = '', errors, same, kind, file = '', files = '' } = JSON.parse(l) as Record<string, string | number | boolean>;
  return [tree, errors, same ? '' : 'WRONG', kind, file, files].filter((x) => x !== '').join(' ');
});

const ONE = `
0 comment src/hub.ts
0 export renamed src/u2.ts
0 export taken away src/hub.ts
0 export added src/hub.ts
0 body: statement added src/hub.ts
0 inferred: value changed src/hub.ts
0 export renamed src/u0.ts
0 file deleted src/u7.ts
8 export renamed src/hub.ts
0 export taken away src/u3.ts
1 body: wrong assignment src/hub.ts
1 import: added src/hub.ts
1 file deleted src/u7.ts
1 body: wrong assignment src/hub.ts
`.trim().split('\n');
const TWO = `
0 as it is
1 as it is
a 8 export taken away src/hub.ts
a 8 file deleted src/hub.ts
a 1 branch switch 2
a 1 import: added src/hub.ts
a 1 export renamed src/u2.ts
a 1 forgotten and asked again
b 1 export added src/u2.ts
b 1 forgotten and asked again
b 0 branch switch 2
a 1 import: added src/u2.ts
b 7 export renamed src/seven.ts
a 1 forgotten and asked again
a 0 branch switch 2
b 7 body: value changed src/seven.ts
a 0 signature: parameter added src/hub.ts
a 8 export renamed src/hub.ts
b 1 branch switch 2
a 0 file created src/live-new-200616.ts
a 0 signature: parameter added src/hub.ts
a 0 forgotten and asked again
b 1 import: added src/hub.ts
a 8 export taken away src/hub.ts
a 1 branch switch 2
b 1 export added src/new.ts
b 1 forgotten and asked again
b 1 file created src/live-new-704656.ts
a 1 file deleted src/u2.ts
b 1 import: added src/u2.ts
b 0 branch switch 2
b 0 export added src/u2.ts
`.trim().split('\n');

describe('random edits', () => {
  test('one tree: the same seed makes the same edits, each is held against the truth, and all is put back', async () => {
    const { w, said, count, seen } = world(['a']);
    assert.equal(await randomEdits(w, ['a'], 7, 14), true);
    assert.deepEqual(rows(said), ONE);
    assert.equal(said.length, ONE.length + 2, 'the first line, the edits, the last line');
    assert.equal(said[0], 'ready\n');
    assert.equal(said.at(-1), 'seed 7: 14 edits, 5 with errors, 0 different; median 12.5 ms, p90 21.5, slowest 23.5\n');
    assert.deepEqual([count('at a'), count('edit')], [1, 24]);
    assert.deepEqual(seen(), { open: 3, quit: 1, left: [0] }, 'never more than three files are open, and none is left changed');
  });

  test('two trees: edits, branch switches and forgotten trees, and after each the other tree is asked too', async () => {
    const { w, said, count, seen } = world(['a', 'b']);
    assert.equal(await randomEdits(w, ['a', 'b'], 3, 30), true);
    assert.deepEqual(said.slice(1, 3), ['{"tree":"a","line":"at 0.5 ms"}\n', '{"tree":"b","line":"at 0.5 ms"}\n']);
    assert.deepEqual(rows(said), TWO);
    assert.equal(said.at(-1), 'seed 3: 30 edits, 23 with errors, 0 different of 64 answers from 2 trees; median 12.5 ms, p90 21.5, slowest 23.5\n');
    assert.deepEqual([count('at'), count('edit'), count('drop')], [62, 41, 5]);
    assert.deepEqual(seen(), { open: 3, quit: 1, left: [0, 0] });
  });

  const race = async (lie: Lie, count = 4): Promise<string> => {
    const { w, said } = world(['a', 'b'], lie);
    assert.equal(await randomEdits(w, ['a', 'b'], 3, count), false);
    return said.join('');
  };
  test('a checker that leaves out an error is told which, with the text that did it', async () => {
    const said = await race('leaves out');
    assert.match(said, /"errors":8,"same":false,"line":"edit 7\.5 ms","extra":\[\],"lost":\["src\/u0[^"]+TS2305: hub"\],"text":"const hub = 10/);
  });
  test('a checker that makes errors up is told the first six, and what stays after the undoing', async () => {
    const said = await race('makes up');
    assert.match(said, /"extra":\["z0","z1","z2","z3","z4","z5"\],"lost":\[\]/);
    assert.match(said, /17 different of 12 answers from 2 trees/);
  });
  test('a checker that gives a tree the answer of the other is found by asking the other', async () => {
    const said = await race('mixes trees');
    assert.equal(said.split('{"kind":"another tree changed its answer","tree":"b"}').length, 3);
    assert.match(said, /3 different of 12 answers/);
  });
  test('a checker that does not take an edit in is found, and again after the branch switch and its undoing', async () => {
    const said = await race('keeps old');
    assert.equal(said.split('"same":false').length, 5);
    assert.equal(said.split('{"kind":"after undo","left":""}').length, 3);
  });
  test('only a file with eight users is one of the many that half of the edits go to', async () => {
    const edits = async (users: number): Promise<number> => {
      const start = Object.fromEntries(Object.entries(START).filter(([f]) => !/u\d/.test(f) || Number(f[5]) < users));
      const { w, said } = world(['a'], 'none', start);
      await randomEdits(w, ['a'], 1, 100);
      return rows(said).filter((r) => r.includes('src/hub.ts')).length;
    };
    const [seven, eight] = [await edits(7), await edits(8)];
    assert.ok(seven < 30 && eight > 45, `${seven} and ${eight} of 100`);
  });
  test('a race that finds too few edits to make has not passed', async () => {
    const { w, said } = world(['a'], 'none', {});
    assert.equal(await randomEdits(w, ['a'], 1, 5), false);
    assert.match(said.join(''), /seed 1: 0 edits, 0 with errors, 0 different/);
  });
});

/** Each kind with dice that always throw 0, so it takes the first place it finds: before, after. */
const KINDS: Readonly<Record<string, readonly [string, string]>> = {
  comment: ['a;\n\nb;\n\n', 'a;\n// live 0\n\nb;\n\n'],
  'body: statement added': ['f(a: A): B<c> => {\n}', 'f(a: A): B<c> => {\n  void 0;\n}'],
  'body: value changed': ['x1 = 77; y = 5;', 'x1 = 10; y = 5;'],
  'body: wrong assignment': ['function f() {\n}', "function f() {\n  const live: number = 'a'; void live;\n}"],
  'export added': ['a;\n', "a;\n\nexport const live0 = { a: 1, b: 'x' };\n"],
  'export renamed': ['const a = 1; export class B {}', 'const a = 1; export class BLive {}'],
  'export taken away': ['export type A = 1;', 'type A = 1;'],
  'signature: annotated type changed': ['f(a: number): boolean {', 'f(a: number): string {'],
  'signature: parameter added': ['export function f(a: A)', 'export function f(live: number, a: A)'],
  'type: optional member added': ['export interface A extends B { c: D }', 'export interface A extends B { readonly liveMember?: number; c: D }'],
  'type: needed member added': ['export interface A { c: D }', 'export interface A { readonly liveMember: number; c: D }'],
  'type: member type changed': ['{ a?: boolean; b: number }', '{ a?: string; b: number }'],
  'type: member removed': ['{\n  readonly a?: B;\n  c: D;\n}', '{\n  c: D;\n}'],
  'type: literal changed': ["'a' | 'b-c' | 'd'", "'a' | 'b-c_x' | 'd'"],
  'inferred: return changed': ['(a) => a.b, 1', '(a) => String(a.b), 1'],
  'inferred: value changed': ['\nexport const a = b;\n', '\nexport const a = 1 as unknown as Date ?? b;\n'],
  'import: name dropped': ["import type { A, B } from 'c'", "import type { B } from 'c'"],
  'import: wrong path': ["import { a } from './b.ts'", "import { a } from './b-live.ts'"],
  'import: added': ['a;', "import { cpus as liveCpus } from 'node:os';\na;\nexport const liveCount: number = liveCpus().length;\n"],
  'syntax error': ['f(a);\ng();\n', 'f(a;\ng();\n'],
};
describe('the kinds of edit', () => {
  const zero = { rnd: () => 0, big: () => '0', pick: <T>(all: readonly T[]) => all[0] }, kinds = kindsOf(zero);
  test('all are here', () => { assert.deepEqual(Object.keys(KINDS), Object.keys(kinds)); });
  for (const [kind, [before, after]] of Object.entries(KINDS)) test(kind, () => { assert.equal(kinds[kind]?.(before), after); });
  test('what finds no place gives the text back', () => {
    const none = "import { cpus } from 'node:os'";
    assert.deepEqual(Object.keys(KINDS).filter((k) => kinds[k]?.(none) !== none), ['export added']);
    assert.equal(kindsOf({ ...zero, rnd: () => 0.3 })['syntax error']?.('f();\n'), 'f();\n');
  });
  test('a seed throws its own numbers, the same each time', () => {
    const throws = (seed: number): string[] => { const d = dice(seed); return [d.big(), String(d.pick(['a', 'b', 'c', 'd'])), d.rnd().toFixed(6)]; };
    assert.deepEqual(throws(1), ['546456', 'b', '0.247042']);
    assert.deepEqual(throws(2), ['855431', 'c', '0.752048']);
    assert.equal(dice(1).pick([]), undefined);
  });
});

/** The door of a program that is right about each tree, on a disk that is a map; `other` says which tree is asked instead, `pids` who answers. */
async function door(other = (tree: string): string => tree, pids = ['7', '7'], cannot = false): Promise<{ said: string[]; left: string[] }> {
  const disk: Files = new Map([['b/rest.ts', "export const r: number = 'x';\n"]]), said: string[] = [];
  const now = (tree: string): Files => new Map([...disk].filter(([p]) => p.startsWith(`${tree}/`)).map(([p, text]) => [p.slice(2), text]));
  const answer = (tree: string): Run => {
    const all = errorsOf(now(tree));
    return { code: cannot ? CANNOT : all.length > 0 ? 2 : 0, out: all.join('\n'), err: '', ms: 0 };
  };
  await twoTrees({
    ask: async (tree) => { await Promise.resolve(); return answer(other(tree)); },
    same: async (name, tree) => { await Promise.resolve(); said.push(`${name}: ${errorsOf(now(tree)).length}`); },
    check: (ok, line) => { said.push(`${ok ? 'ok' : 'BAD'} ${line}`); }, told: (name, r) => `${name}: ${String(r.code)}`,
    put: (f, text, tree) => { disk.set(`${tree}/${f}`, text); },
    gone: (f, tree) => { for (const p of disk.keys()) if (p.startsWith(`${tree}/${f}/`)) disk.delete(p); },
    rename: (from, to) => { for (const [p, text] of disk) if (p.startsWith(`${from}/`)) { disk.delete(p); disk.set(to + p.slice(from.length), text); } },
    residents: () => Promise.resolve([pids.shift() ?? '']),
  }, 'a', 'b');
  return { said, left: [...disk.keys()] };
}
const DOOR = `
two trees: tree 1: 0
two trees: tree 2: 1
the same path, other text: tree 1: 1
the same path, other text: tree 2: 1
ok 12 ask at once, half in each tree
the texts change places: tree 1: 0
the texts change places: tree 2: 2
60 files at once in each, as a branch switch writes them: tree 1: 7
60 files at once in each, as a branch switch writes them: tree 2: 11
ok a tree is removed while it is asked, and never gets the answer of tree 1: 0
the other tree goes on: 7
it comes back: tree 1: 7
it comes back: tree 2: 11
and all of it goes: tree 1: 0
and all of it goes: tree 2: 1
ok all in one program
`.trim().split('\n');
describe('the door with two trees', () => {
  test('each step means something else in each tree, and all of it goes', async () => {
    assert.deepEqual(await door(), { said: DOOR, left: ['b/rest.ts'] });
  });
  const bad = async (...how: Parameters<typeof door>): Promise<string[]> => (await door(...how)).said.filter((l) => l.startsWith('BAD'));
  const TWELVE = 'BAD 12 ask at once, half in each tree', SAME = 'BAD all in one program';
  const REMOVED = 'BAD a tree is removed while it is asked, and never gets the answer of tree 1: 2';
  test('a program that gives one tree the answer of the other is found', async () => {
    assert.deepEqual(await bad(() => 'a'), [TWELVE, REMOVED]);
    assert.deepEqual(await bad(() => 'b'), [TWELVE]);
  });
  test('one that answers wrong only when many ask at once is found', async () => {
    let n = 0;
    assert.deepEqual(await bad((tree) => (++n === 8 ? 'a' : tree)), [TWELVE]);
  });
  test('one that cannot tell is not right, and a second program is noticed', async () => {
    assert.deepEqual(await bad(undefined, undefined, true), [TWELVE]);
    assert.deepEqual(await bad(undefined, ['7', '8']), [SAME]);
  });
});

/** A resident program that holds as many trees as `held` says, one number for each look, and gives `code`; `heard` is all it was asked. */
function resident(held: number[], code = 0, over = true): { d: Resident; heard: string[] } {
  const heard: string[] = [];
  const hear = <T>(line: string, answer: T): Promise<T> => { heard.push(line); return Promise.resolve(answer); };
  const d: Resident = {
    ask: (more) => hear(`ask ${Object.entries(more).map((e) => e.join('=')).join(' ')}`, { code, out: '', err: '', ms: 0 }),
    same: (name, tree) => hear(`${name}, ${tree}`, undefined), check: (ok, line) => { heard.push(`${ok ? 'ok' : 'BAD'} ${line}`); },
    told: (name, r) => `${name}: ${String(r.code)}`, ended: () => hear('ended', over), sleep: (ms) => hear(`sleep ${ms}`, undefined),
    say: (verb) => hear(verb, verb === 'status' ? `running\n${'x: 9 files, 1 MB\n'.repeat((held.length > 1 ? held.shift() : held[0]) ?? 0)}` : ''),
  };
  return { d, heard };
}
describe('the door on a machine short of memory', () => {
  const START_AND_ASK = ['ask LIVE_PRESSED=2 LIVE_PRESSED_S=3', 'on a machine short of memory: tree 1, a', 'on a machine short of memory: tree 2, b',
    'and asked again: tree 1, a', 'and asked again: tree 2, b', 'status'];
  test('both trees are answered, and it waits until only one is held', async () => {
    const { d, heard } = resident([2, 2, 1]);
    await shortOfMemory(d, 'a', 'b');
    assert.deepEqual(heard, [...START_AND_ASK, 'sleep 300', 'status', 'sleep 300', 'status',
      'ok a moment later it holds only the last one: 1', 'stop', 'ended']);
  });
  test('one that goes on holding two is asked for nine seconds, and is bad', async () => {
    const { d, heard } = resident([2]);
    await shortOfMemory(d, 'a', 'b');
    assert.equal(heard.filter((l) => l === 'sleep 300').length, 30);
    assert.deepEqual(heard.slice(-3), ['BAD a moment later it holds only the last one: 2', 'stop', 'ended']);
  });
  test('it ends by itself, and has answered or said that it cannot', async () => {
    const last = async (code: number, over: boolean): Promise<string | undefined> => {
      const { d, heard } = resident([1], code, over);
      await ends(d, 'end', { A: '1' });
      assert.equal(heard[0], 'ask A=1');
      return heard.at(-1);
    };
    assert.deepEqual([await last(0, true), await last(CANNOT, true)], ['ok end: 0', `ok end: ${CANNOT}`]);
    assert.deepEqual([await last(0, false), await last(2, true)], ['BAD end: 0', 'BAD end: 2']);
  });
});
