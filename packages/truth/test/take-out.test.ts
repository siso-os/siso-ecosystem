import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, must, put, runTs } from '../../../test-support/support.ts';
import { removeCopy } from '../lib/fast-clone.ts';
import { canEmpty, emptied, filePairs, planTakeOuts, takeOutRows } from '../take-out.ts';
import type { Listed } from '../take-out.ts';

const after = (source: string, fn?: string, path = 'a.ts'): string => {
  const e = must(emptied(path, source, fn), 'an edit');
  assert.equal(source.split(e.search).length, 2, 'the passage is in the file exactly once');
  return source.replace(e.search, () => e.replace);
};
const gone = (s: string): number => s.split('this feature was taken out').length - 1;

test('every outermost function loses its body, and everything else stays', () => {
  const src = [
    "import { x } from './x.ts';", 'export const RATE = 3;', 'export function pay(n: number): number { const f = () => n; return f() * RATE; }',
    'export const tip = (n: number) => ({ n });', 'export class Till { #n = 0; add(n: number): void { this.#n += n; } get n() { return this.#n; } }',
    'declare function later(): void;', 'export { x };', ''].join('\n');
  const out = after(src);
  assert.equal(gone(out), 4, 'pay, tip, add and the getter; the arrow inside pay goes with it');
  const stays = ["import { x } from './x.ts';", 'export const RATE = 3;', '#n = 0;', 'declare function later(): void;', 'export { x };'];
  for (const kept of stays) assert.ok(out.includes(kept), kept);
  assert.ok(!out.includes('return f()') && !out.includes('({ n })'));
  assert.equal(emptied('a.ts', 'export const RATE = 3;\n'), null, 'a file with no function has nothing to empty');
  assert.equal(gone(after('export const App = () => <p>if (x) {"}"}</p>;\n', undefined, 'a.tsx')), 1, 'page text is not code');
});

test('a named function goes alone, wherever it is held', () => {
  const src = 'export const routes = { list() { return 1; }, save: () => 2 };\nfunction outer() { const inner = () => 3; return inner(); }\n';
  for (const [fn, kept] of [['list', '=> 2'], ['save', 'return 1'], ['inner', 'return inner()']] as const) {
    const out = after(src, fn);
    assert.equal(gone(out), 1, fn); assert.ok(out.includes(kept), fn);
  }
  assert.equal(emptied('a.ts', src, 'nobody'), null);
});

test('two equal bodies: the passage is widened until it is there once', () => {
  const src = 'const a = () => { return 1; };\nconst b = () => { return 1; };\n';
  const out = after(src, 'b');
  assert.match(out, /^const a = \(\) => \{ return 1; \};\nconst b = \(\) => \{ throw/);
  assert.match(out, /ERR_ASSERTION' \}\); \};\n$/, 'nothing of the old body is left');
});

test('tests, fixtures and types are never taken out', () => {
  assert.deepEqual(['a.ts', 'a.tsx', 'a.mjs', 'a.test.ts', 'a.d.ts', 'fixtures/a.ts', 'src/test/a.ts', 'a.json'].filter(canEmpty), ['a.ts', 'a.tsx', 'a.mjs']);
});

test('with no list, a file and the test beside it are a feature and its check', () => {
  const pairs = filePairs(['a.ts', 'a.test.ts', 'b.ts', 'c.tsx', 'c.test.ts', 'd.test.ts']);
  assert.deepEqual(pairs.map((f) => [f.id, f.verifier]), [['a.ts', 'node --test a.test.ts'], ['c.tsx', 'node --test c.test.ts']]);
});

const F = (id: string, over: Partial<Listed> = {}): Listed => ({ id, title: id, code: ['a.ts'], verifier: 'node --test a.test.ts', ...over });
test('a missing verdict is unjudged, never a pass, and a feature keeps the best answer of its parts', () => {
  const list = [F('f', { code: ['a.ts', 'b.ts', 'c.ts'] }), F('unchecked', { verifier: '' }), F('data', { code: ['d.ts'] })];
  const plan = planTakeOuts(list, (code) => code, (p) => (p === 'd.ts' ? 'export const D = 1;' : 'export const f = () => 1;'));
  assert.deepEqual(plan.map((p) => [p.id, p.file]), [['f~0', 'a.ts'], ['f~1', 'b.ts'], ['f~2', 'c.ts']]);
  const rows = takeOutRows(list, plan, [{ id: 'f~0', status: 'SURVIVED', reason: '' }, { id: 'f~1', status: 'KILLED', reason: 'a test assertion failed' }]);
  assert.deepEqual(rows.map((r) => [r.id, r.answer, r.parts.map((p) => p.answer)]), [
    ['f', 'notices', ['blind', 'notices', 'unjudged']], ['unchecked', 'no-check', []], ['data', 'no-code', []]]);
});

test('a function the list names and the file does not have is no code, not a cut of the whole file', () => {
  assert.deepEqual(planTakeOuts([F('f', { fn: 'nobody' })], (code) => code, () => 'export const f = () => 1;'), []);
});

test('a copy a test locked is still removed, and nothing a link points at is touched', (t) => {
  const outside = makeTmp(t, 'take-out-outside'), dir = makeTmp(t, 'take-out-copy');
  put(outside, { 'kept.txt': 'kept' }); put(dir, { 'locked/deep/a.txt': 'a' });
  symlinkSync(outside, join(dir, 'link'), 'dir');
  chmodSync(outside, 0o755); chmodSync(join(dir, 'locked', 'deep'), 0); chmodSync(join(dir, 'locked'), 0);
  removeCopy(dir);
  assert.equal(existsSync(dir), false);
  assert.equal(readFileSync(join(outside, 'kept.txt'), 'utf8'), 'kept'); assert.equal(statSync(outside).mode & 0o777, 0o755);
});

test('a list or a flag that cannot be right is refused, in words, before anything runs', (t) => {
  const dir = makeTmp(t, 'take-out-refused'), list = (...features: unknown[]) => ({ features });
  const bare = (id: string) => ({ id, title: id, code: ['a.ts'], verifier: '' });
  put(dir, {
    'a.ts': 'export const a = (): number => 1;\n',
    'ok.json': list(...['p', 'q', 'r'].map(bare)), 'twice.json': list(bare('p'), bare('p')),
    'untitled.json': list({ ...bare('p'), title: 7 }), 'fn.json': list({ ...bare('p'), fn: 'nobody', verifier: 'node --test a.test.ts' }),
  });
  const run = (file: string, ...args: string[]) =>
    runTs('packages/truth/bin/siso-take-out.ts', ['--repo', dir, '--features', join(dir, file), '--json', ...args], { cwd: dir });
  for (const [file, why, ...args] of [
    ['twice.json', /p is listed twice/], ['untitled.json', /p needs a title, code \(or paths\) and a verifier/],
    ['ok.json', /no feature nobody on the list/, '--only', 'nobody'], ['ok.json', /--shard 3\/2: i\/n/, '--shard', '3/2'],
    ['ok.json', /do not combine/, '--only', 'p', '--shard', '1/2'],
  ] as const) {
    const r = run(file, ...args);
    assert.equal(r.status, 2, `${file} ${args.join(' ')}`); assert.match(r.stderr, why);
  }
  interface Report { schema: string; counts: Record<string, number>; features: { id: string; answer: string }[] }
  const report = (...args: Parameters<typeof run>) => JSON.parse(run(...args).stdout) as Report;
  const shares = ['1/2', '2/2'].map((s) => report('ok.json', '--shard', s).features.map((f) => f.id));
  assert.deepEqual(shares.flat().toSorted(), ['p', 'q', 'r']); assert.ok(shares.every((s) => s.length > 0), 'two shares, both with work');
  const whole = report('fn.json');
  assert.deepEqual([whole.schema, whole.counts], ['siso.take-out/1', { 'no-code': 1 }]);
});

const T = (name: string, body: string): string =>
  `import assert from 'node:assert/strict'; import { test } from 'node:test'; import { ${name} } from './${name}.ts';\n${body}\n`;
test('on a real repo: each kind of check gets its own answer, and the repo is not touched', (t) => {
  const dir = makeTmp(t, 'take-out');
  const feature = (id: string, over: Partial<Listed> = {}): Listed =>
    ({ id, title: `the ${id} feature`, code: [`${id}.ts`], verifier: `node --test ${id}.test.ts`, ...over });
  put(dir, {
    'package.json': { type: 'module' },
    'good.ts': 'export const good = (n: number): number => n + 1;\n', 'good.test.ts': T('good', "test('adds', () => assert.equal(good(1), 2));"),
    'blind.ts': 'export const blind = (n: number): number => n + 1;\n',
    'blind.test.ts': T('blind', "test('is there', () => assert.equal(typeof blind, 'function'));"),
    'loads.ts': 'const make = (): number => 1;\nexport const loads = make();\n',
    'loads.test.ts': T('loads', "test('is one', () => assert.equal(loads, 1));"),
    'red.ts': 'export const red = (): number => 1;\n', 'red.test.ts': T('red', "test('already red', () => assert.equal(red(), 2));"),
    'list.json': { features: [
      feature('good'), feature('blind'), feature('loads', { title: '' }), feature('red'), feature('bare', { code: ['good.ts'], verifier: '' })] },
    'gone.json': { features: [feature('good', { code: ['moved.ts'] })] },
  });
  const run = (...args: string[]) => runTs('packages/truth/bin/siso-take-out.ts', ['--repo', dir, ...args], { cwd: dir });
  const before = readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]);
  const r = run('--features', join(dir, 'list.json'), '--json');
  assert.equal(r.status, 1, r.stderr);
  const report = JSON.parse(r.stdout) as { features: { id: string; answer: string }[] };
  assert.deepEqual(report.features.map((f) => [f.id, f.answer]),
    [['good', 'notices'], ['blind', 'blind'], ['loads', 'only-starts'], ['red', 'unjudged'], ['bare', 'no-check']]);
  assert.deepEqual(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]), before);
  const kept = join(makeTmp(t, 'take-out-report'), 'new', 'folder', 'report.json');
  const one = run('--features', join(dir, 'list.json'), '--only', 'good', '--out', kept);
  assert.equal(one.status, 0, one.stderr); assert.match(one.stdout, /notices {5}good {2}the good feature\ntake-out: 1 notices/);
  assert.match(readFileSync(kept, 'utf8'), /"notices": 1/, 'a report for a folder that is not there yet is kept, not lost');
  assert.equal(run('--features', join(dir, 'list.json'), '--only', 'red').status, 1, 'a check nobody could judge is no pass');
  const unread = run('--features', join(dir, 'list.json'), '--only', 'good', '--timeout', 'soon');
  assert.equal(unread.status, 2); assert.match(unread.stderr, /stopped with no verdicts \(exit 2\)/);
  const pairs = run('--pairs', '{good,blind}.ts');
  assert.equal(pairs.status, 2, 'braces are not a glob here, and an empty set is no pass'); assert.match(pairs.stderr, /has its own test beside it/);
  const beside = run('--pairs', '*.ts');
  assert.equal(beside.status, 1); assert.match(beside.stdout, /take-out: 1 blind, 1 notices, 1 only-starts, 1 unjudged/);
  const lost = run('--features', join(dir, 'gone.json'));
  assert.equal(lost.status, 2); assert.match(lost.stderr, /code that is not there:\n {2}good: moved\.ts/);
});
