// What `verify` says about a repo's own past bugs, on throwaway repos: silence when each one would be noticed, a named row when not.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SCAR_GUARD_ENV } from '../vaccines/index.ts';
import { main, verify } from './index.ts';
import { oldBugs, oldBugsMain } from './old-bugs.ts';

delete process.env[SCAR_GUARD_ENV]; // these repos are the test's own, so it may put bugs back in them when it runs as a guard
const IN_CI = { CI: '1' }, AT_A_DESK = {};
const HEAD = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n";
const plant = { file: 'src/pay.ts', search: 'paid ? 0 : 100', replace: '100' };
type Row = Readonly<Record<string, unknown>>;
const row = (id: string, machineGuard: string, more: Row = { plant }): Row => ({ id, title: `old bug ${id}`, machineGuard, ...more });

function withRepo(scars: unknown, check: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'siso-old-bugs-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(dir, 'src/pay.ts'), 'export const charge = (paid: boolean): number => (paid ? 0 : 100);\n');
    writeFileSync(join(dir, 'src/good.test.ts'), `${HEAD}import { charge } from './pay.ts';\ntest('paid', () => { assert.equal(charge(true), 0); });\n`);
    writeFileSync(join(dir, 'src/hollow.test.ts'), `${HEAD}test('paid', () => { assert.equal(0, 0); });\n`);
    writeFileSync(join(dir, 'SCARS.json'), typeof scars === 'string' ? scars : JSON.stringify({ schema: 'siso.scars/1', scars }));
    check(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const said = (dir: string, env: NodeJS.ProcessEnv, only?: readonly string[]): string[] =>
  oldBugs(dir, env, only).findings.map((f) => `${f.rule} ${f.message.split(/[ :]/)[0] ?? ''}`);

test('in CI every recorded bug is put back: noticed is silent, unnoticed and unplanted are findings', () => {
  withRepo([row('GOOD', 'src/good.test.ts')], (dir) => assert.deepEqual(said(dir, IN_CI), []));
  withRepo([row('GOOD', 'src/good.test.ts'), row('HOLLOW', 'src/hollow.test.ts'), row('BARE', 'src/good.test.ts', {}),
    row('MOVED', 'src/good.test.ts', { plant: { ...plant, search: 'no such line' } }), row('SHAPE', 'src/good.test.ts', { plant: 'x' })], (dir) => {
    assert.deepEqual(said(dir, IN_CI), ['scars/no-plant BARE', 'scars/missed HOLLOW', 'scars/broken MOVED', 'scars/broken SHAPE']);
    assert.match(oldBugs(dir, IN_CI).findings[1]?.fix ?? '', /make that test fail while the bug is in/);
  });
});

test('no list and an empty list say nothing; a list that cannot be read is not an empty one', () => {
  withRepo([], (dir) => { assert.deepEqual(said(dir, IN_CI), []); rmSync(join(dir, 'SCARS.json')); assert.deepEqual(said(dir, IN_CI), []); });
  withRepo('{"scars":', (dir) => assert.deepEqual(said(dir, IN_CI), ['scars/unreadable SCARS.json']));
});

test('at a desk only the bugs a change can reach are put back, and a repo with no trunk to compare with runs them all', () => {
  withRepo([row('HOLLOW', 'src/hollow.test.ts')], (dir) => {
    assert.deepEqual(said(dir, AT_A_DESK), ['scars/missed HOLLOW'], 'no git history');
    const git = (...args: readonly string[]): void => {
      const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
      const r = spawnSync('git', ['-C', dir, ...who, ...args], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'base'], ['update-ref', 'refs/remotes/origin/HEAD', 'HEAD']]) git(...args);
    assert.deepEqual(said(dir, AT_A_DESK), [], 'nothing changed since the trunk');
    assert.deepEqual(said(dir, AT_A_DESK, ['HOLLOW']), ['scars/missed HOLLOW'], 'asked for by name it runs all the same');
    assert.deepEqual(said(dir, IN_CI), ['scars/missed HOLLOW'], 'CI still runs it');
    writeFileSync(join(dir, 'src/pay.ts'), 'export const charge = (paid: boolean): number => (paid ? 0 : 100); // edited\n');
    assert.deepEqual(said(dir, AT_A_DESK), ['scars/missed HOLLOW'], 'the planted file changed');
  });
});

test('asked for one bug it runs that one alone, and an id or a list that is not there is never a pass', () => {
  withRepo([row('GOOD', 'src/good.test.ts'), row('HOLLOW', 'src/hollow.test.ts')], (dir) => {
    assert.deepEqual([said(dir, AT_A_DESK, ['GOOD']), said(dir, AT_A_DESK, ['HOLLOW']), oldBugs(dir, IN_CI, ['GOOD']).ran], [[], ['scars/missed HOLLOW'], 1]);
    assert.deepEqual(said(dir, IN_CI, ['GOOD', 'TYPO']), ['scars/unknown TYPO']);
    rmSync(join(dir, 'SCARS.json'));
    assert.deepEqual(said(dir, IN_CI, ['GOOD']), ['scars/unknown there']);
  });
});

test('the command exits 0 only when every bug asked for was noticed', () => {
  withRepo([row('GOOD', 'src/good.test.ts'), row('HOLLOW', 'src/hollow.test.ts')], (dir) => {
    const run = (...args: readonly string[]): number => oldBugsMain(args, (f) => f.message);
    assert.deepEqual([run(dir, '--only', 'GOOD'), run(dir), run(), run(dir, '--nope')], [0, 1, 2, 2]);
  });
});

test('verify, which every stamped repo runs on each change, asks it too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-old-bugs-verify-'));
  try {
    writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars: [row('BARE', 'src/good.test.ts', {})] }));
    const { ok, findings } = await verify(dir, { noTypecheck: true, noTest: true });
    assert.deepEqual([ok, findings.filter((f) => f.rule === 'scars/no-plant').map((f) => f.rule)], [false, ['scars/no-plant']]);
    assert.equal(await main(['old-bugs', dir]), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
