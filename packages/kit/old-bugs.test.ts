// What `verify` says about a repo's own past bugs, on throwaway repos: silence when each one would be noticed, a named row when not.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { here } from '../../test-support/here.ts';
import { replantScars, SCAR_GUARD_ENV } from '../scar-promote/vaccines/index.ts';
import { kitFiles, main, verify } from './index.ts';
import { oldBugs, oldBugsFor, oldBugsMain } from './old-bugs.ts';

delete process.env[SCAR_GUARD_ENV]; // these repos are the test's own, so it may put bugs back in them when it runs as a guard
const IN_CI = { CI: '1' }, AT_A_DESK = { CI: 'false' };
const HEAD = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n";
const plant = { file: 'src/pay.ts', search: 'paid ? 0 : 100', replace: '100' };
type Row = Readonly<Record<string, unknown>>;
const row = (id: string, machineGuard: string, more: Row = { plant }): Row => ({ id, title: `old bug ${id}`, machineGuard, ...more });

function repo(scars: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-old-bugs-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(dir, 'src/pay.ts'), 'export const charge = (paid: boolean): number => (paid ? 0 : 100);\n');
  writeFileSync(join(dir, 'src/good.test.ts'), `${HEAD}import { charge } from './pay.ts';\ntest('paid', () => { assert.equal(charge(true), 0); });\n`);
  writeFileSync(join(dir, 'src/hollow.test.ts'), `${HEAD}test('paid', () => { assert.equal(0, 0); });\n`);
  writeFileSync(join(dir, 'SCARS.json'), typeof scars === 'string' ? scars : JSON.stringify({ schema: 'siso.scars/1', scars }));
  return dir;
}
function withRepo(scars: unknown, check: (dir: string) => void): void {
  const dir = repo(scars);
  try { check(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
type Rows = ReturnType<typeof replantScars>['rows'];
const known = new Map<string, Rows>();
/** Puts a bug back for real the first time; the same bug in the same files gets the same answer, and is not put back again. */
const once: typeof replantScars = (dir, asked, total) => {
  const at = (file: string | undefined): string => (file !== undefined && existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : '');
  const keys = asked.map((s) => JSON.stringify([s, at(s.plant?.file), at(s.guard)])), fresh = asked.filter((_, i) => !known.has(keys[i] ?? ''));
  const report = replantScars(dir, fresh, total);
  for (const [i, s] of asked.entries()) if (fresh.includes(s)) known.set(keys[i] ?? '', report.rows.filter((r) => r.scar === s.key));
  return { ...report, rows: keys.flatMap((k) => known.get(k) ?? []) };
};
const names = (list: readonly { readonly rule: string; readonly message: string }[]): string[] =>
  list.map((f) => `${f.rule} ${f.message.split(/[ :]/)[0] ?? ''}`);
const said = (dir: string, env: NodeJS.ProcessEnv, only?: readonly string[]): string[] =>
  names(oldBugs(dir, env, only === undefined ? { replant: once } : { only, replant: once }).findings);
const git = (dir: string, ...args: readonly string[]): void => {
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  const r = spawnSync('git', ['-C', dir, ...who, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const save = (dir: string, more: unknown): void => writeFileSync(join(dir, 'SCARS.json'), JSON.stringify(more));
/** Commits what is there and calls it the trunk. */
const asTrunk = (dir: string, trunk = 'origin/HEAD'): void => {
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'base'], ['update-ref', `refs/remotes/${trunk}`, 'HEAD']]) git(dir, ...args);
};

test('in CI every recorded bug is put back: noticed is silent, unnoticed and unplanted are findings', () => {
  withRepo([row('GOOD', 'src/good.test.ts')], (dir) => assert.deepEqual(said(dir, IN_CI), []));
  withRepo([row('GOOD', 'src/good.test.ts'), row('HOLLOW', 'src/hollow.test.ts'), row('BARE', 'src/good.test.ts', {}),
    row('MOVED', 'src/good.test.ts', { plant: { ...plant, search: 'no such line' } }), row('SHAPE', 'src/good.test.ts', { plant: 'x' })], (dir) => {
    assert.deepEqual(said(dir, IN_CI), ['scars/no-plant BARE', 'scars/missed HOLLOW', 'scars/broken MOVED', 'scars/broken SHAPE']);
    assert.match(oldBugs(dir, IN_CI, { replant: once }).findings[1]?.fix ?? '', /make that test fail while the bug is in/);
  });
});

test('no list and an empty list say nothing; a list that cannot be read is not an empty one', () => {
  withRepo([], (dir) => { assert.deepEqual(said(dir, IN_CI), []); rmSync(join(dir, 'SCARS.json')); assert.deepEqual(said(dir, IN_CI), []); });
  withRepo('{"scars":', (dir) => assert.deepEqual(said(dir, IN_CI), ['scars/unreadable SCARS.json']));
});

test('in CI a row counts as gone when any change that lands with this run dropped it, not the last one alone', () => {
  withRepo([row('GOOD', 'src/good.test.ts')], (dir) => {
    asTrunk(dir, 'origin/main');
    save(dir, { scars: [] });
    git(dir, 'commit', '-qam', 'the first change drops the row');
    writeFileSync(join(dir, 'note'), 'x');
    for (const args of [['add', '.'], ['commit', '-qm', 'the second is about something else']]) git(dir, ...args);
    assert.deepEqual(said(dir, IN_CI), ['scars/gone GOOD']);
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    assert.deepEqual(said(dir, IN_CI), [], 'on the trunk itself it is the commit before');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD~2');
    git(dir, 'checkout', '-q', 'refs/remotes/origin/main');
    writeFileSync(join(dir, 'note'), 'y');
    for (const args of [['add', '.'], ['commit', '-qm', 'the trunk went on'], ['update-ref', 'refs/remotes/origin/main', 'HEAD'],
      ['checkout', '-q', 'HEAD@{2}']]) git(dir, ...args);
    assert.deepEqual(said(dir, IN_CI), [], 'a trunk that went elsewhere says nothing of this commit: the commit before');
  });
});

test('at a desk only the bugs a change can reach are put back, and a repo with no trunk to compare with runs them all', () => {
  withRepo([row('HOLLOW', 'src/hollow.test.ts')], (dir) => {
    assert.deepEqual(said(dir, AT_A_DESK), ['scars/missed HOLLOW'], 'no git history');
    asTrunk(dir);
    assert.deepEqual(said(dir, AT_A_DESK), [], 'nothing changed since the trunk');
    assert.deepEqual(said(dir, AT_A_DESK, ['HOLLOW']), ['scars/missed HOLLOW'], 'asked for by name it runs all the same');
    assert.deepEqual(said(dir, IN_CI), ['scars/missed HOLLOW'], 'CI still runs it');
    writeFileSync(join(dir, 'src/pay.ts'), 'export const charge = (paid: boolean): number => (paid ? 0 : 100); // edited\n');
    assert.deepEqual(said(dir, AT_A_DESK), ['scars/missed HOLLOW'], 'the planted file changed');
  });
});

test('the proved ratchet decides: each way a row can owe something keeps the change from landing, and a clean list lands', () => {
  const lands = (dir: string, only?: readonly string[]): boolean =>
    oldBugs(dir, AT_A_DESK, { ...(only === undefined ? { all: true } : { only }), replant: once }).lands;
  const good = row('GOOD', 'src/good.test.ts'), bare = row('BARE', 'src/good.test.ts', {}), hollow = row('HOLLOW', 'src/hollow.test.ts');
  withRepo([good, bare, hollow, row('LOST', 'src/none.test.ts')], (dir) => {
    asTrunk(dir);
    assert.deepEqual(['GOOD', 'BARE', 'HOLLOW', 'LOST', 'NOPE'].map((id) => lands(dir, [id])), [true, false, false, false, false]);
    save(dir, { scars: [] });
    assert.equal(lands(dir), false, 'every row is gone');
    const why = 'the bill is a type of its own now';
    save(dir, { scars: [], retired: { GOOD: why, HOLLOW: why, LOST: why } });
    assert.equal(lands(dir), true, 'each says why');
  });
});

test('a bug that leaves the list is named, at a desk and in CI, until the list says why it cannot come back', () => {
  for (const trunk of ['origin/HEAD', 'origin/main', 'origin/master']) {
    withRepo([row('GOOD', 'src/good.test.ts'), row('BARE', 'src/good.test.ts', {})], (dir) => {
      asTrunk(dir, trunk);
      save(dir, { scars: [] });
      assert.deepEqual(said(dir, AT_A_DESK), ['scars/gone GOOD'], trunk);
    });
  }
  withRepo([row('GOOD', 'src/good.test.ts')], (dir) => {
    asTrunk(dir);
    assert.deepEqual(said(dir, IN_CI), [], 'one commit deep there is nothing to compare with');
    rmSync(join(dir, 'SCARS.json'));
    assert.deepEqual([said(dir, AT_A_DESK), names(oldBugsFor(dir, AT_A_DESK, true, once))], [['scars/gone GOOD'], ['scars/gone GOOD']], 'the whole list went');
    git(dir, 'commit', '-qam', 'drop it');
    assert.deepEqual(said(dir, IN_CI), ['scars/gone GOOD'], 'CI looks at the commit before');
    save(dir, { scars: [], retired: { GOOD: 'the bill is a type of its own now' } });
    assert.deepEqual([said(dir, AT_A_DESK), said(dir, IN_CI)], [[], []]);
  });
  withRepo('{"scars":', (dir) => {
    asTrunk(dir);
    save(dir, { scars: [row('GOOD', 'src/good.test.ts')] });
    assert.deepEqual(said(dir, AT_A_DESK), [], 'the change that mends a list nobody could read');
  });
});

test('told to run no tests, a desk only reads the list and the lines it names; CI runs the guards all the same', () => {
  withRepo([row('HOLLOW', 'src/hollow.test.ts'), row('MOVED', 'src/good.test.ts', { plant: { ...plant, search: 'no such line' } }),
    row('TWICE', 'src/good.test.ts', { plant: { ...plant, search: 'paid' } }), row('BARE', 'src/good.test.ts', {})], (dir) => {
    const read = ['scars/no-plant BARE', 'scars/broken MOVED', 'scars/broken TWICE'];
    assert.deepEqual(names(oldBugsFor(dir, AT_A_DESK, true)), read);
    const ran = [...read, 'scars/missed HOLLOW'].toSorted();
    for (const all of [oldBugsFor(dir, IN_CI, true, once), oldBugsFor(dir, AT_A_DESK, undefined, once)]) assert.deepEqual(names(all).toSorted(), ran);
  });
});

test('asked for one bug it runs that one alone, and an id or a list that is not there is never a pass', () => {
  withRepo([row('GOOD', 'src/good.test.ts'), row('HOLLOW', 'src/hollow.test.ts')], (dir) => {
    assert.deepEqual([said(dir, AT_A_DESK, ['GOOD']), said(dir, AT_A_DESK, ['HOLLOW'])], [[], ['scars/missed HOLLOW']]);
    assert.equal(oldBugs(dir, IN_CI, { only: ['GOOD'], replant: once }).ran, 1);
    assert.deepEqual(said(dir, IN_CI, ['GOOD', 'TYPO']), ['scars/unknown TYPO']);
    rmSync(join(dir, 'SCARS.json'));
    assert.deepEqual(said(dir, IN_CI, ['GOOD']), ['scars/unknown there']);
  });
});

test('the command says what it put back, and exits 0 only when every bug asked for was noticed', async (t) => {
  const kit = join(resolve(fileURLToPath(import.meta.url), '../../..'), 'bin/siso-kit.ts');
  const dir = repo([row('GOOD', 'src/good.test.ts'), row('HOLLOW', 'src/hollow.test.ts')]);
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const last = (stdout: string): string => stdout.trimEnd().split('\n').at(-1) ?? '';
  const run = async (...args: readonly string[]): Promise<readonly [number | null, string]> => {
    const r = await here((argv) => oldBugsMain(argv, (f) => f.message, once), ...args);
    return [r.status, last(r.stdout)];
  };
  const typed = spawnSync(process.execPath, [kit, 'old-bugs', dir], { encoding: 'utf8' }); // the real command, that puts both back itself
  assert.deepEqual([typed.status, last(typed.stdout)], [1, 'old bugs: 1 not noticed or not shown']);
  assert.deepEqual(await run(dir, '--preview', '--only', 'GOOD'), [0, 'preview GOOD: paid']);
  assert.deepEqual(await run(dir, '--preview'), [1, 'preview HOLLOW: no failed assertion']);
  assert.equal((await run(dir, '--preview', '--only', 'TYPO'))[0], 2);
  assert.deepEqual(await run(dir, '--only', 'GOOD'), [0, 'old bugs: 1 put back, 1 noticed']);
  assert.deepEqual(await run(dir), [1, 'old bugs: 1 not noticed or not shown']);
  assert.deepEqual((await run(dir, '--only', ' GOOD , HOLLOW'))[0], 1, 'spaces in the list are no part of a name');
  assert.deepEqual([(await run())[0], (await run(dir, '--nope'))[0], (await run(dir, '--only', ' ,'))[0]], [2, 2, 2]);
});

test('verify asked for no tests runs none for the old bugs either, at a desk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-old-bugs-read-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/pay.ts'), 'export const charge = (paid: boolean): number => (paid ? 0 : 100);\n');
    writeFileSync(join(dir, 'src/hollow.test.ts'), `${HEAD}test('t', () => { assert.ok(true); });\n`);
    writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars: [row('HOLLOW', 'src/hollow.test.ts')] }));
    const scars = async (noTest: boolean): Promise<string[]> =>
      (await verify(dir, { noTypecheck: true, noTest, env: { ...process.env, ...AT_A_DESK } })).findings.map((f) => f.rule).filter((r) => r === 'scars/missed');
    assert.deepEqual([await scars(true), await scars(false)], [[], ['scars/missed']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('verify, which every stamped repo runs on each change, asks it too, and the stamp tells an agent how', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-old-bugs-verify-'));
  try {
    writeFileSync(join(dir, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars: [row('BARE', 'src/good.test.ts', {})] }));
    const { ok, findings } = await verify(dir, { noTypecheck: true, noTest: true });
    assert.deepEqual([ok, findings.filter((f) => f.rule === 'scars/no-plant').length], [false, 1]);
    assert.equal(await main(['old-bugs', dir]), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const params = { name: 'shop', role: 'client', liveHosts: [], trunks: ['main'], owners: [], protectedPaths: [], skills: [] } as const;
  const stamped = (path: string): string => kitFiles(params, '').find((f) => f.path === path)?.body ?? '';
  const told = stamped('AGENTS.md');
  assert.match(stamped('.github/workflows/verify.yml'), /with:\n {10}fetch-depth: 2\n {10}persist-credentials: false\n {6}- id: bedrock_store/);
  assert.match(told, /row in SCARS\.json: `\{ id, title, machineGuard: <its test>, plant: \{ file, search, replace \},\n {2}safeToDeleteWhen \}`/);
  assert.match(told, /`node \.agents\/siso-kit\.ts old-bugs \. --only <id>` plants it in a\n {2}copy, where the test must fail/);
});
