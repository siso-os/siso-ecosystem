// answers must show a planted change with an input that really shows it, call two versions the same only when nothing
// differed, and refuse by name what it cannot run. A false alarm is as bad as a miss: a function against itself is quiet.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { answers, compiler, tell, type Tree, type Verdict } from './answers.ts';
import { parts, same } from './compare.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const tree = (files: Readonly<Record<string, string>>): Tree => ({ has: (p) => p in files, read: (p) => files[p] });
const t = compiler(ROOT);
const against = (was: string, now: string, more: Readonly<Record<string, string>> = {}, stopAtFirst = false): Promise<Verdict[]> =>
  answers(t, ROOT, tree({ 'rule.ts': was, ...more }), tree({ 'rule.ts': now, ...more }), ['rule.ts'], {
    ms: stopAtFirst ? 5000 : 700,
    seed: 5,
    hangMs: 1000,
    stopAtFirst,
  });
const only = async (was: string, now: string, more?: Readonly<Record<string, string>>, stopAtFirst = false): Promise<Verdict> => {
  const found = await against(was, now, more, stopAtFirst);
  assert.equal(found.length, 1, JSON.stringify(found));
  return found[0] ?? assert.fail();
};

// Each: what stood there, what was planted, and why it is hard to hit by chance.
const PLANTED: readonly (readonly [name: string, was: string, now: string])[] = [
  ['an edge', 'export const f = (n: number): boolean => n <= 1000;', 'export const f = (n: number): boolean => n < 1000;'],
  [
    'a big number of the code',
    'export const f = (n: number): number => (n > 987654 ? 1 : 0);',
    'export const f = (n: number): number => (n > 987655 ? 1 : 0);',
  ],
  [
    'a letter by its number',
    'export const f = (s: string): boolean => s.charCodeAt(0) <= 31;',
    'export const f = (s: string): boolean => s.charCodeAt(0) < 31;',
  ],
  [
    'a text a regular expression wants',
    'export const f = (s: string): boolean => /^v\\d+\\.\\d+-rc$/.test(s);',
    'export const f = (s: string): boolean => /^v\\d+\\.\\d$/.test(s);',
  ],
  [
    'a word inside what another expression takes',
    'export const f = (l: readonly string[]): boolean => l.some((s) => { const g = /^ {2}group: (.*)$/.exec(s);' +
      ' return /\\bgithub\\.sha\\b/.test(g?.[1] ?? ""); });',
    'export const f = (l: readonly string[]): boolean => l.length < 0;',
  ],
  [
    'whole lists that must be right at once',
    'const eq = (a: readonly string[], b: readonly string[]): boolean => a.join() === b.join();\n' +
      "export const f = (a: string[], b: string[], n: number): boolean => eq(a, ['stop', 'close', 'gone']) && eq(b, ['stop', 'kill']) && n > 7;",
    'const eq = (a: readonly string[], b: readonly string[]): boolean => a.join() === b.join();\n' +
      "export const f = (a: string[], b: string[], n: number): boolean => eq(a, ['stop', 'close', 'gone']) && eq(b, ['stop', 'kill']) && n > 8;",
  ],
  [
    'two things that belong together',
    'type R = { id: string; n: number };\nexport const f = (l: readonly R[]): number => new Set(l.map((x) => `${x.id}:${x.n}`)).size;',
    'type R = { id: string; n: number };\nexport const f = (l: readonly R[]): number => l.length;',
  ],
  [
    'a constant beside the function',
    'const RATE = 3;\nexport const f = (n: number): number => n * RATE;',
    'const RATE = 4;\nexport const f = (n: number): number => n * RATE;',
  ],
  [
    'an exception is an answer',
    "export const f = (n: number): number => { if (n < 0) throw new RangeError('below'); return n; };",
    "export const f = (n: number): number => { if (n < 0) throw new RangeError('under'); return n; };",
  ],
  [
    'what it does to its input',
    'export const f = (l: number[]): number => { l.sort((a, b) => a - b); return l.length; };',
    'export const f = (l: number[]): number => l.length;',
  ],
  ['the time', 'export const f = (due: number): boolean => Date.now() > due;', 'export const f = (due: number): boolean => Date.now() >= due;'],
  [
    'a union',
    "type S = { k: 'a'; n: number } | { k: 'b'; s: string };\nexport const f = (x: S): string => (x.k === 'a' ? String(x.n) : x.s);",
    "type S = { k: 'a'; n: number } | { k: 'b'; s: string };\nexport const f = (x: S): string => (x.k === 'a' ? String(x.n) : x.s.trim());",
  ],
];
for (const [name, was, now] of PLANTED)
  test(`a planted change is shown: ${name}`, async () => {
    const v = await only(was, now, {}, true);
    assert.ok((v.said?.changed ?? 0) > 0, JSON.stringify(v));
    const e = v.said?.examples[0] ?? assert.fail(`no example: ${JSON.stringify(v)}`);
    assert.notEqual(e.was, e.now);
  });

test('the smallest example is small, and it is the edge itself', async () => {
  const v = await only('export const f = (n: number): boolean => n <= 1000;', 'export const f = (n: number): boolean => n < 1000;');
  assert.deepEqual(
    v.said?.examples.map((e) => [e.input, e.was, e.now]),
    [['1000', 'true', 'false']],
  );
  assert.match(tell(v), /^CHANGED {2}rule\.ts:1 f: [\d,]+ of [\d,]+ inputs in [\d.]+ s.*\n {4}1000\n {8}was {2}true\n {8}now {2}false/);
});

test('another way to write the same rule is the same', async () => {
  const v = await only(
    'export const f = (l: readonly number[]): number => l.reduce((a, b) => a + b, 0);',
    'export function f(l: readonly number[]): number { let s = 0; for (const x of l) s += x; return s; }',
  );
  assert.equal(v.said?.changed, 0, JSON.stringify(v));
  assert.ok((v.said?.tried ?? 0) > 1000);
});

test('when no input came to the changed code it says so, and does not call it the same', async () => {
  const rule = (then: number): string =>
    `export const f = (s: string): number => { let h = 7; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);` +
    ` return h === 123456789 ? ${then} : 0; };`;
  const v = await only(rule(1), rule(2));
  assert.equal(v.said?.changed, 0);
  assert.equal(v.said?.reached, 0);
  assert.match(tell(v), /^UNTRIED {2}rule\.ts:1 f: none of [\d,]+ inputs .* came to the changed code, so this says nothing/);
});

test('comments, types and functions that did not change are not run', async () => {
  assert.deepEqual(
    await against(
      'export const f = (n: number): number => n;\nexport const g = (n: number): number => n;',
      '/** Said better. */\nexport const f = (count: number): number => count;\nexport const g = (n: number): number => (n satisfies number);',
    ).then((v) => v.filter((x) => x.name === 'g')),
    [],
  );
});

test('a file is found in its version, also in a folder that is not on the disk now', async () => {
  const v = await only(
    "import { twice } from './gone/deep/sum.ts';\nexport const f = (n: number): number => twice(n);",
    "import { twice } from './gone/deep/sum.ts';\nexport const f = (n: number): number => twice(n) + 1;",
    { 'gone/deep/sum.ts': 'export const twice = (n: number): number => n * 2;' },
  );
  assert.ok((v.said?.changed ?? 0) > 0, JSON.stringify(v));
});

test('a new function is named as one that nothing was compared with', async () => {
  const v = await against(
    'export const f = (n: number): number => n;',
    'export const f = (n: number): number => n;\nexport const g = (n: number): number => n;',
  );
  assert.deepEqual(v.map(tell), ['new      rule.ts:2 g: no older one to compare it with']);
});

test('of two long answers only the places that differ are printed', async () => {
  const rule = (id: string): string =>
    `export const f = (n: number): unknown => ({ list: [{ id: ${id}, words: 'a long line of words that nobody wants to read twice', n }],` +
    ` why: 'another long line of words that is the same in both versions' });`;
  const v = await only(rule("'one'"), rule("n > 5 ? 'two' : 'one'"));
  assert.deepEqual(
    v.said?.examples.map((e) => [e.input, e.was, e.now]),
    [['6', ".list[0].id: 'one'", ".list[0].id: 'two'"]],
  );
});

test('of a long input that it changed, too', async () => {
  const rule = (to: string): string =>
    `export const f = (l: { id: string; words: string; n: number }[]): void => {` +
    ` for (const x of l) { x.words = 'a long line of words that nobody wants to read twice'; if (x.n > 5) x.id = '${to}'; } };`;
  const v = await only(rule('one'), rule('two')),
    e = v.said?.examples[0];
  assert.deepEqual([e?.was, e?.now], ["left its input[0][0].id: 'one'", "left its input[0][0].id: 'two'"], JSON.stringify(e));
});

test('where neither version answers, that is no change: small numbers are tried instead', async () => {
  const rule = (then: number): string =>
    `export const f = (from: number): number => { let n = 0; for (let i = 0; i < Math.abs(from); i++) n += 1; return n > 7 ? ${then} : 0; };`;
  const same = await only(rule(1), rule(1).replace('let n = 0', 'let n = 0 * 1'));
  assert.equal(same.said?.hung ?? same.said?.changed, 0, JSON.stringify(same));
  assert.match(tell(same), /neither version answers on -?[\d.e+]+, so no number above 1000 was tried/);
  const other = await only(rule(1), rule(2));
  assert.ok((other.said?.changed ?? 0) > 0, JSON.stringify(other));
});

test('a change inside a tagged text is no reason to stop', async () => {
  const f = (what: string): string => `export const f = (s: string): boolean => new RegExp(String.raw\`^${what}\\b\`).test(s);`;
  const v = await only(f('stop'), f('halt'), {}, true);
  assert.ok((v.said?.changed ?? 0) > 0, tell(v));
});
test('a function that moved to another file is asked against the one it was, and a new one of another name is new', async () => {
  const f = (n: number): string => `export function rate(n: number): number { return n > ${n} ? 2 : 1; }\n`;
  const other = 'export const z = 1;\n';
  const files = ['a.ts', 'b.ts'];
  const run = (was: Record<string, string>, now: Record<string, string>): Promise<Verdict[]> =>
    answers(t, ROOT, tree(was), tree(now), files, { ms: 300, seed: 5, hangMs: 1000, stopAtFirst: true });
  const same = await run({ 'a.ts': f(7), 'b.ts': other }, { 'a.ts': '', 'b.ts': other + f(7) });
  assert.deepEqual(same, [], 'the same text in another file is no news');
  const [v, ...more] = await run({ 'a.ts': f(7), 'b.ts': other }, { 'a.ts': '', 'b.ts': other + f(8) });
  assert.deepEqual([v?.from, (v?.said?.changed ?? 0) > 0, more.length], ['a.ts', true, 0]);
  const [x, ...rest] = await answers(
    t,
    ROOT,
    tree({ 'a/one.ts': f(7), 'a/two.ts': f(9) }),
    tree({ 'b/one.ts': f(8), 'b/two.ts': f(9) }),
    ['a/one.ts', 'a/two.ts', 'b/one.ts', 'b/two.ts'],
    { ms: 300, seed: 5, hangMs: 1000, stopAtFirst: true },
  );
  assert.deepEqual([x?.from, (x?.said?.changed ?? 0) > 0, rest.length], ['a/one.ts', true, 0], 'two of one name, each to its own');
  const two = await run({ 'a.ts': f(7), 'b.ts': other }, { 'a.ts': '', 'b.ts': other + f(7).replace('rate', 'price') });
  assert.deepEqual(new Set(two.map((x) => `${x.name} ${x.fresh ? 'new' : x.gone ? 'gone' : 'run'}`)), new Set(['price new', 'rate gone']));
});
test('changed code that nothing was run for is named, never passed over', async () => {
  const code = (n: number, call = ''): string =>
    `export const LIST = [1, ${n}];\nexport class C { m(): number { return ${n}; } }\nconst K = ${n};\nexport const f = (x: number): number => x + K;\n${call}`;
  const said = await against(code(2), code(3, 'console.log(LIST);\n'), {}, true);
  assert.deepEqual(
    new Set(said.map((v) => `${v.name}: ${v.unseen?.split(',')[0] ?? 'run'}`)),
    new Set(['(top of the file): code that runs when the file is loaded', 'C: a class', 'LIST: a value', 'f: run']),
  );
  assert.deepEqual(await against(code(2), code(2)), []);
});
test('a version that never answers is ended, and named with its input', async () => {
  const v = await only('export const f = (n: number): number => (n === 2 ? 0 : 1);', 'export const f = (n: number): number => { while (n === 2); return 1; };');
  assert.match(v.said?.hung ?? '', /^the new version gave no answer within 1000 ms on 2$/);
});

// In each, `$` is 1 in the old version and 2 in the new.
const REFUSED: readonly (readonly [body: string, why: RegExp])[] = [
  ["import { readFileSync } from 'node:fs';\nexport const f = (p: string): string => readFileSync(p, 'utf8') + $;", /^node itself \(readFileSync\)$/],
  ['export const f = (n: number): number => Math.random() * n * $;', /^chance \(Math\.random\)$/],
  ['let seen = 0;\nexport const f = (n: number): number => (seen += n * $);', /a module variable that changes/],
  ['const seen: number[] = [];\nexport const f = (n: number): number => seen.push(n * $);', /^changes the module's seen$/],
  ['export const f = async (n: number): Promise<number> => n * $;', /^async/],
  ['export const f = (g: () => number): number => g() * $;', /^a function as an input$/],
  ['export const f = (n: number): (() => number) => () => n * $;', /^its answer is a function$/],
  ["import type { Gone } from './gone.ts';\nexport const f = (x: Gone): string => String(x) + $;", /^an input whose type is not to be found here$/],
  ['export const f = (...n: number[]): number => n.length * $;', /^any number of inputs \(\.\.\.\)$/],
];
for (const [body, why] of REFUSED)
  test(`refused by name: ${String(why)}`, async () => {
    const v = await only(body.replace('$', '1'), body.replace('$', '2'));
    assert.match(v.refused ?? JSON.stringify(v), why);
  });

test('equal means equal: order of a list, a missing field, not-a-number, a map', () => {
  assert.ok(same({ a: 1, b: [Number.NaN] }, { b: [Number.NaN], a: 1 }));
  assert.ok(!same([1, 2], [2, 1]));
  assert.ok(!same({ a: undefined }, {}));
  assert.ok(!same(0, -0));
  assert.ok(same(0, -0, true));
  assert.ok(!same(new Map([['a', 1]]), new Map([['a', 2]])));
  assert.throws(
    () =>
      same(
        () => 1,
        () => 1,
      ),
    /two functions cannot be compared/,
  );
});

test('where two answers part: a field that is new, gone or another', () => {
  assert.deepEqual(parts({ a: 1, b: [1, 2], c: 3 }, { a: 1, b: [1, 5], d: 4 }), [
    ['.b[1]', '2', '5'],
    ['.c', '3', 'not there'],
    ['.d', 'not there', '4'],
  ]);
  assert.deepEqual(parts([1], [1, 2]), [['', '[ 1 ]', '[ 1, 2 ]']]);
});

test('the command: 1 when an answer changed, 0 when none did, 2 when it could not run', (x) => {
  const own = mkdtempSync(join(tmpdir(), 'answers-'));
  x.after(() => {
    rmSync(own, { recursive: true, force: true });
  });
  const git = (...a: string[]): void => {
    const r = spawnSync('git', ['-C', own, '-c', 'user.name=t', '-c', 'user.email=t', ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const run = (...a: string[]): { status: number | null; stdout: string; stderr: string } =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'answers.ts'), '--ms', '600', ...a], { cwd: own, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(own, 'rule.ts'), 'export const f = (n: number): number => (n > 5 ? 1 : 0);\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  assert.equal(run('--base', 'HEAD').status, 0);
  writeFileSync(join(own, 'rule.ts'), 'export const f = (n: number): number => (n >= 5 ? 1 : 0);\n');
  const r = run('--base', 'HEAD');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /CHANGED {2}rule\.ts:1 f: /);
  assert.equal(run('--base', 'nothing').status, 2);
});
