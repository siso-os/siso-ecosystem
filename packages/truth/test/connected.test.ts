import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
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
  const fullEmpty = JSON.parse(run(dir, '--json').stdout) as { files: number };
  const cleanJson = run(dir, '--since', 'HEAD', '--json');
  assert.equal(cleanJson.status, 0, 'what was there before is not this change\'s to answer for');
  assert.deepEqual(JSON.parse(cleanJson.stdout), {
    schema: 'siso.connected/1', programs: ['main.ts'], files: fullEmpty.files, unconnected: [], notLoaded: 0,
  });
  assert.equal(
    run(dir, '--since', 'HEAD').stdout.trim(),
    `connected: 1 program(s) load ${fullEmpty.files} files; they use nothing of 0 new, and 0 more new are loaded by none`,
  );
  const index = ["export { pay } from './pay.ts';", "export { AUDIT_LIMIT } from './audit.ts';", "export { tips } from './tips.ts';", ''];
  put(dir, { 'till/tips.ts': fn('tips'), 'till/index.ts': index.join('\n') });
  git('add', '.');
  const red = run(dir, '--since', 'HEAD', '--json');
  const fullAfter = JSON.parse(run(dir, '--json').stdout) as { files: number; unconnected: { file: string; reach: string; bytes: number }[] };
  const expectedTips = fullAfter.unconnected.filter((f) => f.file === 'till/tips.ts');
  assert.equal(red.status, 1);
  assert.deepEqual(JSON.parse(red.stdout), {
    schema: 'siso.connected/1', programs: ['main.ts'], files: fullAfter.files, unconnected: expectedTips, notLoaded: 0,
  });
  const redText = run(dir, '--since', 'HEAD');
  assert.equal(redText.status, 1);
  assert.equal(redText.stdout.trim(), [
    `loaded-only  ${String(expectedTips[0]?.bytes).padStart(7)} bytes  till/tips.ts`,
    `connected: 1 program(s) load ${fullAfter.files} files; they use nothing of 1 new, and 0 more new are loaded by none`,
  ].join('\n'));
  put(dir, { 'main.ts': "import { pay, tips } from './till/index.ts';\nconsole.log(pay(tips(1)));\n" });
  assert.equal(run(dir, '--since', 'HEAD').status, 0);
  put(dir, { 'extra-script.ts': fn('extra') });
  git('add', 'extra-script.ts');
  const allJson = run(dir, '--since', 'HEAD', '--all', '--json');
  const fullAllAfter = JSON.parse(run(dir, '--all', '--json').stdout) as {
    files: number; unconnected: { file: string; reach: string; bytes: number }[];
  };
  assert.equal(allJson.status, 0);
  assert.deepEqual(JSON.parse(allJson.stdout), {
    schema: 'siso.connected/1', programs: ['main.ts'], files: fullAllAfter.files,
    unconnected: fullAllAfter.unconnected.filter((f) => f.file === 'extra-script.ts'), notLoaded: 1,
  });
  put(dir, { 'node_modules/pkg/ignored.ts': fn('ignored'), 'real-dir/inner.ts': fn('inner') });
  symlinkSync('extra-script.ts', join(dir, 'link-file.ts'));
  symlinkSync('real-dir', join(dir, 'link-dir'));
  git('add', '-f', 'node_modules/pkg/ignored.ts', 'link-file.ts', 'link-dir');
  const filtered = run(dir, '--since', 'HEAD', '--all', '--json');
  assert.equal(filtered.status, 0);
  assert.deepEqual(names(filtered.stdout), ['extra-script.ts'], 'symlinks and node_modules stay ignored like walk()');
});

test('scoped whole-weight pass matches the full build and skips pass 2 when empty', async (t) => {
  const dir = shop(t);
  put(dir, {
    'till/shared.ts': `${fn('sharedLive')}${fn('sharedDead')}`,
    'till/helper.ts': `import { sharedLive } from './shared.ts';\n${fn('helperUsed', ' + sharedLive(1)')}${fn('helperUnused')}`,
    'till/effect.ts': `export const FLAG = 7;\nglobalThis.console.log(FLAG);\n${fn('effectUnused')}`,
    'till/barrel.ts': "export * from './helper.ts';\nexport * from './shared.ts';\nexport * from './effect.ts';\n",
    'main.ts': "import { AUDIT_LIMIT, pay } from './till/index.ts';\nimport { FLAG, helperUsed } from './till/barrel.ts';\nimport './page.css';\n"
      + "import './tables.sql';\nconsole.log(pay(AUDIT_LIMIT + helperUsed(FLAG)));\n",
  });
  const full = await weighPrograms(dir, ['main.ts']);
  const cases: readonly (readonly string[])[] = [
    ['till/refund.ts'],
    ['till/refund.ts', 'till/ledger.ts'],
    ['till/helper.ts', 'till/shared.ts', 'till/barrel.ts', 'till/effect.ts'],
    ['till/pay.ts', 'till/audit.ts', 'till/refund.ts', 'till/ledger.ts'],
    ['script.ts'],
    ['page.css'],
    [],
  ];
  for (const subset of cases) {
    const only = new Set(subset);
    const scoped = await weighPrograms(dir, ['main.ts'], only);
    assert.equal(scoped.size, full.size, `subset [${subset.join(', ')}] keeps loaded file count`);
    for (const [file, fullWeight] of full) {
      const got = scoped.get(file);
      assert.ok(got !== undefined, `${file} stays in map`);
      assert.equal(got.kept, fullWeight.kept, `${file} kept matches for [${subset.join(', ')}]`);
      if (only.has(file)) {
        assert.deepEqual(got, fullWeight, `${file} whole & kept match for [${subset.join(', ')}]`);
        assert.equal(reachOf(got), reachOf(fullWeight), `${file} reach matches for [${subset.join(', ')}]`);
      } else {
        assert.equal(got.whole, 0, `${file} outside only leaves whole unmeasured`);
      }
    }
    for (const file of subset) {
      if (!full.has(file)) {
        assert.equal(scoped.get(file), undefined, `${file} stays not-loaded`);
        assert.equal(reachOf(scoped.get(file)), 'not-loaded');
      }
    }
  }
  put(dir, { 'main.ts': "import { missing } from './missing.ts';\nmissing();\n" });
  await assert.rejects(() => weighPrograms(dir, ['main.ts'], new Set()), /missing\.ts/,
    'empty only set still verifies every program builds');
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
