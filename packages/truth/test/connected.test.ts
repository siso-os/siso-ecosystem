import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { makeTmp, put, runTs } from '../../../test-support/support.ts';
import { declaredPrograms, reachOf, unconnected, weighPrograms } from '../connected.ts';
import { takeOutRows } from '../take-out.ts';

const body = (n: number): string => Array.from({ length: n }, (_, i) => `  total += Math.sqrt(${i} + total);`).join('\n');
const fn = (name: string, inside = ''): string => `export function ${name}(total: number): number {\n${body(12)}\n  return total${inside};\n}\n`;

const checks = (name: string): string => ["import assert from 'node:assert/strict';", "import { test } from 'node:test';",
  `import { ${name} } from './index.ts';`, `test('${name}', () => assert.ok(${name}(1) > 1));`, ''].join('\n');

/** A shop: the till runs. Its folder's index.ts also lists refunds (which use a ledger) and an audit whose limit is all that anyone reads. */
function shop(t: TestContext): string {
  const dir = makeTmp(t, 'connected');
  put(dir, {
    'package.json': { type: 'module' },
    'gates.config.json': { prodEntrypoints: ['main.ts', 'README.md'] },
    'main.ts': "import { AUDIT_LIMIT, pay } from './till/index.ts';\nimport './page.css';\nimport './tables.sql';\nconsole.log(pay(AUDIT_LIMIT));\n",
    'page.css': 'p { color: red }\n', 'tables.sql': 'SELECT 1;\n',
    'till/index.ts': [
      "export { pay } from './pay.ts';", "export { refund } from './refund.ts';", "export { AUDIT_LIMIT, audit } from './audit.ts';",
      "export type { Coin } from './types.ts';", ''].join('\n'),
    'till/pay.ts': fn('pay'), 'till/types.ts': 'export interface Coin { readonly n: number }\n',
    'till/refund.ts': `import { post } from './ledger.ts';\n${fn('refund', ' + post(1)')}`, 'till/ledger.ts': fn('post'),
    'till/audit.ts': `export const AUDIT_LIMIT = 3;\n${fn('audit')}`, 'script.ts': fn('script'),
    'till/refund.test.ts': checks('refund'), 'till/pay.test.ts': checks('pay'),
  });
  return dir;
}

test('listed in the index and never called is not connected, all the way down the chain', async (t) => {
  const dir = shop(t), before = readdirSync(dir), weights = await weighPrograms(dir, ['main.ts']);
  const reach = (file: string): string => reachOf(weights.get(file));
  assert.deepEqual(['till/pay.ts', 'till/refund.ts', 'till/ledger.ts', 'till/audit.ts', 'script.ts'].map(reach),
    ['runs', 'loaded-only', 'loaded-only', 'loaded-only', 'not-loaded']);
  assert.equal(reachOf({ whole: 0, kept: 0 }), 'runs', 'a file of types has no code to miss');
  assert.deepEqual([reachOf({ whole: 100, kept: 10 }), reachOf({ whole: 100, kept: 9 })], ['runs', 'loaded-only']);
  assert.deepEqual(readdirSync(dir), before, 'nothing is written');
});

test('the largest comes first, and a file nobody loads is as big as it is on disk', () => {
  const weights = new Map([['a.ts', { whole: 50, kept: 0 }], ['b.ts', { whole: 90, kept: 1 }], ['c.ts', { whole: 10, kept: 10 }]]);
  assert.deepEqual(unconnected(['a.ts', 'b.ts', 'c.ts', 'd.ts'], weights, () => 7), [
    { file: 'b.ts', reach: 'loaded-only', bytes: 90 }, { file: 'a.ts', reach: 'loaded-only', bytes: 50 }, { file: 'd.ts', reach: 'not-loaded', bytes: 7 }]);
});

test('the programs come from the repo itself, and only code can be one', (t) => {
  assert.deepEqual(declaredPrograms(shop(t)), ['main.ts']);
  assert.deepEqual(declaredPrograms(makeTmp(t, 'connected-bare')), []);
});

const run = (dir: string, ...args: string[]) => runTs('packages/truth/bin/siso-connected.ts', ['--repo', dir, ...args], { cwd: dir });
const names = (stdout: string): string[] => (JSON.parse(stdout) as { unconnected: { file: string }[] }).unconnected.map((f) => f.file).toSorted();

test('the command lists what is not connected, and refuses to guess', (t) => {
  const dir = shop(t), list = run(dir);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /loaded-only +\d+ bytes {2}till\/refund\.ts/); assert.doesNotMatch(list.stdout, /pay\.ts|script\.ts|test\.ts/);
  assert.match(list.stdout, /1 program\(s\) load \d+ files; they use nothing of 3, and 2 more are loaded by none/);
  assert.deepEqual(names(run(dir, '--json').stdout), ['till/audit.ts', 'till/ledger.ts', 'till/refund.ts']);
  assert.ok(names(run(dir, '--json', '--all').stdout).includes('script.ts'));
  const two = run(dir, '--json', '--program', 'main.ts', '--program', 'till/refund.ts');
  assert.deepEqual(names(two.stdout), ['till/audit.ts'], 'one more program, less unconnected');
  put(dir, { 'main.ts': "import { gone } from './gone.ts';\ngone();\n" });
  const broken = run(dir);
  assert.equal(broken.status, 2, 'a program that does not build judges nothing'); assert.match(broken.stderr, /do not build[\s\S]+gone\.ts/);
  put(dir, { 'gates.config.json': {} });
  for (const [why, ...args] of [
    [/name the programs/], [/--since nowhere is no commit/, '--program', 'main.ts', '--since', 'nowhere'], [/--x/, '--x'],
  ] as const) {
    const r = run(dir, ...args);
    assert.equal(r.status, 2); assert.match(r.stderr, why);
  }
});

test('since a commit: only new code is judged, and new code nobody uses is red until something calls it', (t) => {
  const dir = shop(t), git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'shop');
  assert.equal(run(dir, '--since', 'HEAD').status, 0, 'what was there before is not this change\'s to answer for');
  const index = ["export { pay } from './pay.ts';", "export { AUDIT_LIMIT } from './audit.ts';", "export { tips } from './tips.ts';", ''];
  put(dir, { 'till/tips.ts': fn('tips'), 'till/index.ts': index.join('\n') });
  git('add', '.');
  const red = run(dir, '--since', 'HEAD', '--json');
  assert.equal(red.status, 1); assert.deepEqual(names(red.stdout), ['till/tips.ts']);
  put(dir, { 'main.ts': "import { pay, tips } from './till/index.ts';\nconsole.log(pay(tips(1)));\n" });
  assert.equal(run(dir, '--since', 'HEAD').status, 0);
});

test('take-out: a check that notices code no program uses proves a spare copy, not the feature', (t) => {
  const f = { id: 'f', title: 'f', code: ['a.ts', 'b.ts'], verifier: 'x' }, cut = { search: '', replace: '', invariant: 'f', test: 'x' };
  const plan = [{ ...cut, id: '1', file: 'a.ts' }, { ...cut, id: '2', file: 'b.ts' }], ran = [
    { id: '1', status: 'KILLED', reason: 'a test assertion failed' }, { id: '2', status: 'SURVIVED', reason: '' }];
  const answer = (runs?: (file: string) => boolean): string | undefined => takeOutRows([f], plan, ran, runs)[0]?.answer;
  assert.deepEqual([answer(), answer((p) => p === 'a.ts'), answer((p) => p === 'b.ts')], ['notices', 'notices', 'spare']);
  const dir = shop(t), r = runTs('packages/truth/bin/siso-take-out.ts', ['--repo', dir, '--pairs', 'till/*.ts'], { cwd: dir });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /notices +till\/pay\.ts/); assert.match(r.stdout, /spare +till\/refund\.ts/);
  put(dir, { 'gates.config.json': { prodEntrypoints: ['gone.ts'] } });
  const lost = runTs('packages/truth/bin/siso-take-out.ts', ['--repo', dir, '--pairs', 'till/*.ts'], { cwd: dir });
  assert.equal(lost.status, 2); assert.match(lost.stderr, /do not build[\s\S]+gone\.ts/);
});
