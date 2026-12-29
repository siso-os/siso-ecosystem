// The worker mode earns its place only if it gives the verdict a process of its own gives, mutant by mutant. So the main test
// here runs both on the same mutants and compares every row; the rest is about what a worker must refuse to judge.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { git, makeTmp, put } from '../../test-support/harness.ts';
import { measure, parseArgs, runGroup } from './diff-mutants.ts';
import { runMutationGate, type MutationPlan } from './mutation-gate/index.ts';
import { compileSchemata, runWorkerSchemata, type Mutant, type SchemataPlan, type SchemataRun } from './worker-schemata.ts';

const HEAD = "import assert from 'node:assert/strict';\nimport { describe, it, test } from 'node:test';\n";
const TIMEOUT = 60_000;

/** An edit of the one place `from` stands in `source`. */
function edit(source: string, id: string, from: string, to: string): Mutant {
  assert.equal(source.split(from).length, 2, `${id}: "${from}" must stand in the source once`);
  return { id, offset: source.indexOf(from), from, to };
}

function judge(files: Readonly<Record<string, string>>, mutants: readonly Mutant[], more: Partial<SchemataPlan> = {}): SchemataRun {
  return runWorkerSchemata({ read: path => files[path], target: 'a.ts', tests: ['a.test.ts'], mutants, timeoutMs: TIMEOUT, ...more });
}

const BASKET = `import { sum } from './sum.ts';
export interface Line { readonly price: number; readonly count: number }
const RATES = [0, 5, 10].map(rate => rate + 1);
let calls = 0;
export const open = (a: boolean, b: boolean, c: boolean): boolean => a || b && c;
export const total = (lines: readonly Line[]): number => sum(lines.map(line => line.price * line.count));
export const named = (() => 1) as () => number;
export function rate(index: number): number {
  calls++;
  if (index < 0) throw new RangeError('negative');
  return RATES[index] ?? 99;
}
export const seen = (): number => calls;
export const first = (lines: readonly Line[] | null): number | undefined => lines?.at(0)?.price;
export function swap(pair: [number, number]): [number, number] {
  let [left, right] = pair;
  let moves = 0
  moves++
  ;[left, right] = [right, left]
  return [left, right * (moves > 0 ? 1 : 2)];
}
export async function later(n: number): Promise<number> { return await Promise.resolve(n - 1) }
export const label = (n: number): string => \`\${n === 1 ? 'one' : 'many'}\`;
`;
const PROJECT = {
  'package.json': '{ "type": "module" }',
  'src/basket.ts': BASKET,
  'src/sum.ts': 'export function sum(all: readonly number[]): number { let out = 0; for (const n of all) out += n; return out }\n',
  'src/basket.test.ts': `${HEAD}import { first, label, later, named, open, rate, seen, swap, total } from './basket.ts';
test('open', () => { assert.equal(open(true, false, false), true); assert.equal(open(false, true, false), false); });
test('total', () => assert.equal(total([{ price: 4, count: 3 }, { price: 1, count: 1 }]), 13));
describe('the rest', () => {
  it('rates', () => { assert.equal(rate(1), 6); assert.throws(() => rate(-1), RangeError); assert.equal(seen(), 2); });
  it('swaps', () => { assert.deepEqual(swap([1, 2]), [2, 1]); });
  it('is late', async () => { assert.equal(await later(3), 2); });
});
test('first', () => { assert.equal(first(null), undefined); assert.equal(first([{ price: 4, count: 1 }]), 4); });
test('names', () => { assert.equal(named.name, 'named'); assert.equal(label(1), 'one'); });
`,
  'src/more.test.ts': `${HEAD}import { rate, seen } from './basket.ts';\ntest('shares one module', () => { rate(0); assert.ok(seen() > 0); });\n`,
};
const MUTANTS: readonly (Mutant & { readonly expected: string })[] = [
  ['precedence', 'a || b && c', 'a || b || c', 'killed'],
  ['outer operator', 'a || b', 'a && b', 'killed'],
  ['multiply', 'line.price * line.count', 'line.price + line.count', 'killed'],
  ['at load time', 'rate + 1', 'rate + 2', 'killed'],
  ['module state', 'calls++', 'calls += 2', 'killed'],
  ['boundary', 'index < 0', 'index <= 0', 'error'],
  ['survivor', '?? 99', '?? 98', 'survived'],
  ['message only', "'negative'", "'below zero'", 'survived'],
  ['a TypeError', 'sum(lines', '(null as never as typeof sum)(lines', 'error'],
  ['optional chain', 'lines?.at(0)', 'lines!.at(0)', 'error'],
  ['a name that is lost', '(() => 1) as', '((() => () => 1)()) as', 'killed'],
  ['a type, unplaced', 'price: number;', 'price: 7;', 'survived'],
  ['a statement, unplaced', 'let moves = 0', 'let moves = -5', 'killed'],
  ['a pattern, unplaced', '[left, right] = [right, left]', '[right, left] = [right, left]', 'killed'],
  ['late', 'n - 1', 'n + 1', 'killed'],
  ['in a template', 'n === 1', 'n !== 1', 'killed'],
  ['no longer code', '(n: number): string', '(n: number: string', 'error'],
].map(([id = '', from = '', to = '', expected = '']) => ({ ...edit(BASKET, id, from, to), expected }));

test('workers and processes give every mutant the same verdict, and the workers take less time', (t) => {
  const plan: MutationPlan = { files: PROJECT, target: 'src/basket.ts', tests: ['src/basket.test.ts', 'src/more.test.ts'],
    mutants: MUTANTS.map(({ id, offset, from, to }) => ({ id, offset, from, to })), timeoutMs: TIMEOUT };
  const time = (mode: 'subprocess' | 'worker-schemata') => {
    const started = performance.now(), ledger = runMutationGate({ ...plan, mode });
    return { ledger, ms: Math.round(performance.now() - started) };
  };
  const slow = time('subprocess'), fast = time('worker-schemata');
  t.diagnostic(JSON.stringify({ mutants: MUTANTS.length, subprocessMs: slow.ms, workerSchemataMs: fast.ms }));
  assert.equal(slow.ledger.baseline, 'passed');
  assert.deepEqual(slow.ledger.results, MUTANTS.map(({ id, expected }) => ({ id, status: expected })));
  assert.deepEqual(fast.ledger.results, slow.ledger.results);
  assert.equal(fast.ledger.ok, false);
  assert.notEqual(fast.ledger.key, slow.ledger.key, 'the two modes never share a cached ledger');
  assert.ok(fast.ms < slow.ms, `${fast.ms} ms in workers, ${slow.ms} ms in processes`);

  // The equality above must not come from handing the work back to processes.
  const alone = runWorkerSchemata({ ...plan, read: path => new Map(Object.entries(PROJECT)).get(path), timeoutMs: TIMEOUT });
  assert.equal(alone.unsupported, null);
  assert.deepEqual([...alone.undecided], [['no longer code', 'does not parse']]);
  assert.equal(alone.verdicts.size, MUTANTS.length - 1);
  assert.ok(alone.placed >= 11 && alone.placed < MUTANTS.length - 1, `${alone.placed} placed`);
});

test('a mutant that never stops is ended by its loop count, long before the clock, even when the code catches the error', (t) => {
  const source = `export function count(n: number): number { let i = 0; while (i < n) i++; return i }
export function safe(n: number): number { try { let k = 0; for (; k < n;) { k += 1 } return k } catch { return n } }
`;
  const files = { 'a.ts': source, 'a.test.ts': `${HEAD}import { count, safe } from './a.ts';
test('count', () => { assert.equal(count(3), 3); assert.equal(safe(3), 3); });\n` };
  const started = performance.now();
  const run = judge(files, [edit(source, 'endless', 'i++', 'i--'), edit(source, 'caught', 'k += 1', 'k += 0')]);
  const ms = Math.round(performance.now() - started);
  t.diagnostic(JSON.stringify({ endlessMutants: 2, ms, wallTimeoutMs: TIMEOUT }));
  assert.deepEqual([...run.verdicts], [['endless', 'timeout'], ['caught', 'timeout']]);
  assert.ok(ms < TIMEOUT / 2, `${ms} ms`);
});

test('a long loop that does end is not called endless', () => {
  const source = 'export const step = (): number => 1;\nexport function reach(n: number): number { let i = 0; while (i < n) i += step(); return i }\n';
  const files = { 'a.ts': source, 'a.test.ts': `${HEAD}import { reach } from './a.ts';\ntest('reach', () => { assert.equal(reach(4), 4); });\n` };
  const slow = edit(source, 'slow', '=> 1', '=> 0.000001');
  assert.deepEqual([...judge(files, [slow]).verdicts], [['slow', 'assertion']]);
  assert.deepEqual([...judge(files, [slow], { tickBudget: 1_000 }).verdicts], [['slow', 'timeout']], 'the budget is the caller\'s to set');
});

test('a project a worker cannot run like a process is refused, with the reason', () => {
  const pure = 'export const one = (): number => 1;\n', call = "test('one', () => { assert.equal(one(), 1); });\n";
  const use = `${HEAD}import { one } from './a.ts';\n`, change = [edit(pure, 'two', '=> 1', '=> 2')];
  const cases: readonly (readonly [RegExp, Readonly<Record<string, string>>])[] = [
    [/uses process/, { 'a.ts': pure, 'a.test.ts': `${use}test('env', () => { assert.ok(process.pid); });\n` }],
    [/imports node:fs/, { 'a.ts': pure, 'a.test.ts': `import 'node:fs';\n${use}${call}` }],
    [/uses import\.meta/, { 'a.ts': pure, 'a.test.ts': `${use}${call}import.meta.url;\n` }],
    [/imports at run time/, { 'a.ts': pure, 'a.test.ts': `${use}${call}await import('./a.ts');\n` }],
    [/passes node:test on/, { 'a.ts': pure, 'a.test.ts': `import * as t from 'node:test';\n${use}${call}t.test('x', () => {});\n` }],
    [/type module/, { 'package.json': '{}', 'a.ts': pure, 'a.test.ts': use + call }],
    [/no import or export/, { 'a.ts': pure, 'b.ts': 'var x = 1;\n', 'a.test.ts': `import './b.ts';\n${use}${call}` }],
    [/b\.ts is not in the project/, { 'a.ts': pure, 'a.test.ts': `import './b.ts';\n${use}${call}` }],
    [/options or a callback/, { 'a.ts': pure, 'a.test.ts': `${use}test('one', { timeout: 9 }, () => {});\n` }],
    [/test\.skip/, { 'a.ts': pure, 'a.test.ts': `${use}${call}test.skip('one', () => {});\n` }],
    [/t\.diagnostic/, { 'a.ts': pure, 'a.test.ts': `${use}test('one', (t) => { t.diagnostic('x'); });\n` }],
    [/registration\.then/, { 'a.ts': pure, 'a.test.ts': `${use}await ${call}` }],
    [/does not load/, { 'a.ts': pure, 'a.test.ts': `${use.replace('describe', 'mock')}${call}` }],
    [/without a test/, { 'a.ts': pure, 'a.test.ts': use }],
    [/green in a worker: assertion/, { 'a.ts': pure, 'a.test.ts': `${use}${call.replace('1);', '3);')}` }],
  ];
  for (const [reason, files] of cases) {
    const run = judge(files, change);
    assert.match(run.unsupported ?? 'supported', reason);
    assert.equal(run.verdicts.size, 0);
  }
  // Refusing costs time and nothing else: the gate then asks a process.
  const files = { 'a.ts': pure, 'a.test.ts': `${use}test('one', (t) => { t.diagnostic('x'); assert.equal(one(), 1); });\n` };
  const gate = runMutationGate({ files, target: 'a.ts', tests: ['a.test.ts'], mutants: change, timeoutMs: TIMEOUT, mode: 'worker-schemata' });
  assert.deepEqual([gate.ok, gate.results], [true, [{ id: 'two', status: 'killed' }]]);
});

test('a mutant whose failure a worker cannot name for certain gets no verdict, and the others keep theirs', () => {
  const source = `export const value = async (): Promise<number> => 1;
export const side = (): void => { void value(); };
export const depth = (n: number): number => n === 0 ? 0 : depth(n - 1);
export const table = Object.freeze({ one: 1 });
export const plain = (): number => 1;
`;
  const files = { 'a.ts': source, 'a.test.ts': `${HEAD}import { depth, plain, side, table, value } from './a.ts';
test('all', async () => { side(); assert.equal(depth(2), 0); assert.equal(table.one, 1); assert.equal(await value(), 1); assert.equal(plain(), 1); });\n` };
  const run = judge(files, [
    edit(source, 'stray rejection', 'void value()', "void Promise.reject(new Error('lost'))"),
    edit(source, 'never settles', '=> 1;\nexport const side', '=> new Promise<number>(() => {});\nexport const side'),
    edit(source, 'too deep', 'depth(n - 1)', 'depth(n + 1)'),
    edit(source, 'does not load', 'Object.freeze({ one: 1 })', 'missing'),
    edit(source, 'reaches out', 'Object.freeze({ one: 1 })', '{ one: process.pid }'),
    edit(source, 'odd throw', '(): number => 1', "(): number => { throw 'text' }"),
    edit(source, 'plain', '(): number => 1', '(): number => 2'),
  ]);
  assert.equal(run.unsupported, null);
  assert.deepEqual([...run.verdicts], [['plain', 'assertion']]);
  assert.deepEqual([...run.undecided.keys()].toSorted(),
    ['does not load', 'never settles', 'odd throw', 'reaches out', 'stray rejection', 'too deep']);
  assert.match(run.undecided.get('stray rejection') ?? '', /nobody handled/);
  assert.match(run.undecided.get('reaches out') ?? '', /uses process/);
});

test('nothing one mutant does is there for the next: a changed global costs the worker its life, module state starts again', () => {
  const source = `export const mark = (): unknown => Reflect.get(Array.prototype, 'mark');
let uses = 0;
export const use = (): number => { uses += 1; return uses };
`;
  const files = { 'a.ts': source, 'a.test.ts': `${HEAD}import { mark, use } from './a.ts';
test('clean', () => { assert.equal(mark(), undefined); assert.equal(use(), 1); assert.equal(use(), 2); });\n` };
  const dirty = edit(source, 'dirty', "Reflect.get(Array.prototype, 'mark')", "void Reflect.set(Array.prototype, 'mark', 1)");
  const harmless = edit(source, 'harmless', 'uses += 1', 'uses += 1.0');
  const run = judge(files, [harmless, dirty, { ...harmless, id: 'after' }, { ...harmless, id: 'and again' }], { workers: 1 });
  assert.deepEqual([...run.verdicts], [['harmless', 'passed'], ['dirty', 'passed'], ['after', 'passed'], ['and again', 'passed']]);
  assert.equal(run.workers, 2, 'one for the baseline and up to the dirty mutant, one after it');
});

test('a mutant stands in the smallest expression that means the same, and in none when there is no such one', () => {
  const at = (source: string, from: string, to: string): string | undefined => {
    const out = compileSchemata('a.ts', source, [edit(source, 'm', from, to)]);
    assert.notEqual(out, null, 'typescript is a devDependency here');
    return out?.placed.length === 1 ? out.source.replaceAll('globalThis.__SISO_MUTANT_ID === 0', 'M').replaceAll('globalThis.__SISO_TICK();', '#') : undefined;
  };
  assert.equal(at('x = a + b * c;', 'b * c', 'b - c'), 'x = (M ? (a + b - c) : (a + b * c));');
  assert.equal(at('f(a, b);', 'a, b', 'b, a'), 'void (M ? (f(b, a)) : (f(a, b)));');
  assert.equal(at('while (a) b()', 'a', 'c'), 'while ((M ? (c) : (a))) {#b()}');
  assert.equal(at('const x = a?.b.c;', 'a', 'd'), 'const x = (M ? (d?.b.c) : (a?.b.c));', 'an optional chain is one piece');
  assert.equal(at('[a, b] = c;', 'a', 'd'), 'void (M ? ([d, b] = c) : ([a, b] = c));', 'a place to write to is no value');
  assert.equal(at('const f = () => 1;', '1', '2'), 'const f = () => (M ? (2) : (1));');
  for (const [source, from, to] of [
    ['const f = () => 1;', '() => 1', '(x) => 1'], // the function would lose its name
    ['const x = y++\n;(z)', 'const', 'let'],
    ['const x = /a(b)/;', 'b)', 'b'], // a broken pattern would stop the file from loading
    ['let x: 1 = 1;', ': 1', ': 2'],
  ] as const) assert.equal(at(source, from, to), undefined, source);
});

test('--worker-schemata settles kills in diff-mutants first, and changes no verdict', async (t) => {
  const repo = makeTmp(t, 'dm-workers');
  git(repo, 'init', '-q', '.');
  put(repo, { 'package.json': { name: 'age', type: 'module', private: true } });
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
  put(repo, {
    'src/age.ts': 'export const isAdult = (age: number): boolean => age >= 18\nexport const isOld = (age: number): boolean => age > 65\n',
    'src/age.test.ts': `${HEAD}import { isAdult, isOld } from './age.ts'\ndescribe('age', () => {\n`
      + "  it('adult', () => { assert.equal(isAdult(18), true); assert.equal(isAdult(17), false) })\n"
      + "  it('old', () => { assert.equal(isOld(90), true) })\n})\n",
  });
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'age');
  const args = ['--repo', repo, '--base', 'HEAD~1', '--jobs', '2'];
  assert.equal(parseArgs(args).workerSchemata, undefined, 'off unless asked for');
  const cache = join(makeTmp(t, 'dm-workers-cache'), 'entries'), fast = [...args, '--worker-schemata', '--cache-dir', cache];
  const plain = await measure(parseArgs(args)), warm = await measure(parseArgs(fast)), replay = await measure(parseArgs(fast));
  const rows = (report: typeof plain) => report.mutants.map(m => [m.id, m.status]);
  assert.deepEqual(plain.mutants.map(m => m.status), ['killed', 'survived']);
  assert.deepEqual(rows(warm), rows(plain));
  assert.deepEqual(rows(replay), rows(plain));
  assert.ok(replay.mutants.every(m => m.ms === 0), 'a kill in a worker leaves the same receipt');

  // The runs that a process was started for name their mutant: the survivor is there, and the kill is not.
  const seen: string[] = [];
  await measure({ ...parseArgs([...args, '--worker-schemata']), group: (argv, cwd, env, ...rest) => {
    seen.push(env['SISO_DIFF_MUTANT'] ?? '');
    return runGroup(argv, cwd, env, ...rest);
  } });
  assert.deepEqual(plain.mutants.map(m => seen.includes(m.id)), [false, true]);
});
