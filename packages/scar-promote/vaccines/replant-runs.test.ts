// The replant check with real git and real guards, on throwaway repos: a guard that catches its own old bug, one that never did, and every way a plant can be
// unusable. Each must be told apart, because "green" from a guard that guards nothing is how an old bug comes back.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLedgers, replantScars, touchedSince, unplantedNews } from './replant.ts';
import { SCAR_GUARD_ENV } from './repo-vaccines.ts';

// These tests put bugs back in repos of their own, so they still may when they run as somebody's guard.
delete process.env[SCAR_GUARD_ENV];

// Named from the root, so a change to the command is also scored by the test below that runs it.
const CLI = join(resolve(fileURLToPath(import.meta.url), '../../../..'), 'packages/scar-promote/vaccines/bin/siso-scar-guards.ts');
const PAY = 'export function charge(paid: boolean): number {\n  if (paid) return 0;\n  return 100;\n}\n';
const BUG = { file: 'src/pay.ts', search: '  if (paid) return 0;\n', replace: '' };
const CATCHES = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { charge } from './pay.ts';\n"
  + "test('a paid bill is not charged again', () => { assert.equal(charge(true), 0); });\n";
/** Looks like a guard, names the bug, runs green, and never calls the code. */
const HOLLOW = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n"
  + "const charge = (paid: boolean): number => (paid ? 0 : 100);\ntest('a paid bill is not charged again', () => { assert.equal(charge(true), 0); });\n";
const ALREADY_RED = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n"
  + "test('red before anything is planted', () => { assert.equal(1, 2); });\n";

const row = (id: string, machineGuard: string, plant?: unknown): Record<string, unknown> =>
  ({ id, title: `old bug ${id}`, machineGuard, ...(plant === undefined ? {} : { plant }) });
const ledger = (scars: readonly unknown[]): string => `${JSON.stringify({ schema: 'siso.scars/1', scars }, null, 2)}\n`;

function withRepo(scars: readonly unknown[], check: (repo: string) => void): void {
  const repo = mkdtempSync(join(tmpdir(), 'siso-replant-test-'));
  try {
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(repo, 'src/pay.ts'), PAY);
    writeFileSync(join(repo, 'src/catches.test.ts'), CATCHES);
    writeFileSync(join(repo, 'src/hollow.test.ts'), HOLLOW);
    writeFileSync(join(repo, 'src/red.test.ts'), ALREADY_RED);
    writeFileSync(join(repo, 'SCARS.json'), ledger(scars));
    check(repo);
  } finally { rmSync(repo, { recursive: true, force: true }); }
}
function git(repo: string, ...args: readonly string[]): string {
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
  const r = spawnSync('git', ['-C', repo, ...who, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const commit = (repo: string): string => {
  for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'base']]) git(repo, ...args);
  return git(repo, 'rev-parse', 'HEAD');
};
const save = (repo: string, scars: readonly unknown[]): void => writeFileSync(join(repo, 'SCARS.json'), ledger(scars));

test('a guard that catches its old bug passes, one that never called the code is named, and the repo is not written', () => {
  withRepo([row('REAL', 'src/catches.test.ts', BUG), row('HOLLOW', 'src/hollow.test.ts', BUG), row('BARE', 'src/catches.test.ts')], (repo) => {
    const r = replantScars(repo, readLedgers(repo, ['SCARS.json']), undefined, { jobs: 2 });
    assert.deepEqual(r.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught'], ['HOLLOW', 'missed']]);
    assert.deepEqual([r.ok, r.scars, r.planted, r.ran, r.caught, r.unplanted], [false, 3, 2, 2, 1, ['BARE']]);
    assert.match(r.rows[1]?.detail ?? '', /stayed green with its own bug back: old bug HOLLOW/);
    assert.deepEqual(Object.entries(r.clean).map(([guard, c]) => [guard, c.tests, c.pass]), [['src/catches.test.ts', 1, 1], ['src/hollow.test.ts', 1, 1]],
      'the runs without a bug can answer for the guards');
    assert.equal(readFileSync(join(repo, 'src/pay.ts'), 'utf8'), PAY);
    assert.equal(existsSync(join(repo, '.out')), false, 'nothing is kept in the repo, so nothing old can answer for it');
    assert.equal(replantScars(repo, readLedgers(repo, ['SCARS.json']).slice(0, 1)).ok, true, 'and with no options it picks its own');
  });
});

test('a plant that cannot be tried is broken, never caught', () => {
  withRepo([
    row('GONE', 'src/catches.test.ts', { ...BUG, search: 'no such line' }), row('RED', 'src/red.test.ts', BUG),
    row('NOT-A-TEST', 'src/pay.ts', BUG), row('EDITS-TEST', 'src/catches.test.ts', { ...BUG, file: 'src/catches.test.ts' }),
    row('SHAPE', 'src/catches.test.ts', { file: 'src/pay.ts' }), row('SYNTAX', 'src/catches.test.ts', { ...BUG, replace: '  if (paid {\n' }),
    row('SHELL', 'src/$(x).test.ts', BUG), row('SPACE', 'src/a b.test.ts', BUG), { machineGuard: 'src/pay.ts', plant: BUG },
  ], (repo) => {
    writeFileSync(join(repo, 'src/a b.test.ts'), CATCHES);
    const r = replantScars(repo, readLedgers(repo, ['SCARS.json']), undefined, { jobs: 2 });
    assert.deepEqual(r.rows.map((x) => x.status), Array.from({ length: 9 }, () => 'broken'));
    const why = Object.fromEntries(r.rows.map((x) => [x.scar, x.detail]));
    assert.match(why['GONE'] ?? '', /is in src\/pay\.ts 0 times, not once/);
    assert.match(why['NOT-A-TEST'] ?? '', /is not a test/);
    assert.match(why['EDITS-TEST'] ?? '', /edits a test/);
    assert.match(why['SHAPE'] ?? '', /needs file, search and replace/);
    assert.match(why['SPACE'] ?? '', /plain path/);
    assert.match(why['scars[8]'] ?? '', /is not a test/, 'a row with no id is named by its place');
    assert.deepEqual([r.ok, r.caught], [false, 0]);
  });
});

test('a runner that never started is told as it said it, not as a guard that noticed', () => {
  withRepo([row('REAL', 'src/catches.test.ts', BUG)], (repo) => {
    const [r] = replantScars(repo, readLedgers(repo, ['SCARS.json']), undefined, { timeoutSec: 0 }).rows;
    assert.equal(r?.status, 'broken');
    assert.match(r.detail, /usage|--timeout/);
  });
});

const HEAD = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n";
const one = (repo: string): readonly (string | undefined)[] => {
  const [r] = replantScars(repo, readLedgers(repo, ['SCARS.json']), undefined, { jobs: 1 }).rows;
  return [r?.status, r?.detail];
};

test('a plant that only breaks the code is no catch: a test that crashed noticed nothing', () => {
  withRepo([row('CRASH', 'src/loads.test.ts', { file: 'src/fee.ts', search: 'const FEE = 100;\n', replace: '' })], (repo) => {
    writeFileSync(join(repo, 'src/fee.ts'), 'const FEE = 100;\nexport const fee = FEE;\n');
    writeFileSync(join(repo, 'src/loads.test.ts'), `${HEAD}import './fee.ts';\ntest('looks at nothing', () => { assert.equal(1, 1); });\n`);
    assert.deepEqual(one(repo), ['broken', 'exit 1 without assertion evidence']);
  });
});

test('a guard that looks at the folder it runs in is not taken for one that notices the bug, and a guard writes nothing into the repo', () => {
  withRepo([row('FOLDER', 'src/folder.test.ts', BUG)], (repo) => {
    writeFileSync(join(repo, 'src/folder.test.ts'), `${HEAD}import {\n  writeFileSync,\n} from\n  'node:fs';\n`
      + `test('same folder', () => { writeFileSync('written.txt', 'x'); assert.notEqual(process.cwd(), ${JSON.stringify(repo)}); });\n`);
    assert.equal(one(repo)[0], 'missed');
    assert.equal(existsSync(join(repo, 'written.txt')), false);
  });
});

test('a path that is not plainly a file of this repo is refused, however it is written', () => {
  const outside = mkdtempSync(join(tmpdir(), 'siso-replant-out-'));
  try {
    withRepo([], (repo) => {
      writeFileSync(join(outside, 'far.test.ts'), CATCHES);
      symlinkSync(join(outside, 'far.test.ts'), join(repo, 'src/link.test.ts'));
      symlinkSync('hollow.test.ts', join(repo, 'src/alias.ts'));
      const guards = ['./src/catches.test.ts', '../x.test.ts', join(outside, 'far.test.ts'), 'src/*.test.ts', '--import=./src/hollow.test.ts',
        'src/link.test.ts', 'src/none.test.ts'];
      const files = ['./src/pay.ts', '../pay.ts', '/etc/hosts', 'src/hollow.TEST.ts', 'src/alias.ts', 'src/none.ts'];
      save(repo, [...guards.map((g, i) => row(`G${String(i)}`, g, BUG)),
        ...files.map((file, i) => row(`F${String(i)}`, 'src/catches.test.ts', { ...BUG, file }))]);
      const rows = replantScars(repo, readLedgers(repo, ['SCARS.json']), undefined, { jobs: 2 }).rows;
      assert.deepEqual(rows.filter((r) => r.status !== 'broken' || !/not a test|plain path|not a file|edits a test|leads to a test/.test(r.detail)), []);
      assert.equal(rows.length, guards.length + files.length);
    });
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test('a guard is told it runs as one, and putting old bugs back from inside a guard is refused, so none can start itself for ever', () => {
  withRepo([row('TOLD', 'src/told.test.ts', BUG)], (repo) => {
    writeFileSync(join(repo, 'src/told.test.ts'), `${CATCHES}test('told', () => { assert.equal(process.env['${SCAR_GUARD_ENV}'], '1'); });\n`);
    assert.equal(one(repo)[0], 'caught');
    process.env[SCAR_GUARD_ENV] = '1';
    try { assert.throws(() => one(repo), /a guard started this/); } finally { delete process.env[SCAR_GUARD_ENV]; }
  });
});

test('against a base: a planted row that goes needs a reason, an id is used once, and a repo inside a repo is read as itself', () => {
  withRepo([row('OLD', 'src/catches.test.ts'), row('KEPT', 'src/catches.test.ts', BUG)], (repo) => {
    const base = commit(repo), news = (): readonly string[] => unplantedNews(repo, base, ['SCARS.json']).map((x) => x.split('. Fix')[0] ?? '');
    const retire = (why: string): void =>
      writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ scars: [row('OLD', 'src/catches.test.ts')], retired: { KEPT: why } }));
    save(repo, [row('OLD', 'src/catches.test.ts')]);
    assert.deepEqual(news(), ['KEPT is gone']);
    retire('done');
    assert.deepEqual(news(), ['KEPT is gone'], 'a word is no reason');
    for (const why of ['ten letter', 'the relay seals every paid room itself now']) {
      retire(why);
      assert.deepEqual(news(), [], why);
    }
    save(repo, [row('OLD', 'src/catches.test.ts'), row('OLD', 'src/hollow.test.ts'), row('KEPT', 'src/catches.test.ts', BUG)]);
    assert.deepEqual(news(), ['OLD: the id OLD is used twice in SCARS.json']);
    save(repo, [row('OLD', 'src/catches.test.ts'), row('KEPT', 'src/catches.test.ts', BUG), { ...row('NULL', 'src/catches.test.ts'), plant: null }]);
    assert.deepEqual(news(), ['NULL: plant is not { file, search, replace }']);
  });
  withRepo([], (repo) => {
    const inner = join(repo, 'apps/web');
    mkdirSync(join(inner, 'src'), { recursive: true });
    writeFileSync(join(inner, 'src/pay.ts'), PAY);
    writeFileSync(join(inner, 'src/catches.test.ts'), CATCHES);
    save(inner, [row('BARE', 'src/catches.test.ts'), row('A', 'src/catches.test.ts', BUG)]);
    const base = commit(repo), near = (): readonly string[] => touchedSince(inner, base, readLedgers(inner, ['SCARS.json']), ['SCARS.json']).map((s) => s.key);
    assert.deepEqual([unplantedNews(inner, base, ['SCARS.json']), near()], [[], []]);
    writeFileSync(join(inner, 'src/pay.ts'), `${PAY}// touched\n`);
    assert.deepEqual(near(), ['A']);
  });
});

test('against a base: a new row needs its bug, no row may lose it, and an old bare row is left alone', () => {
  withRepo([row('OLD', 'src/catches.test.ts'), row('KEPT', 'src/catches.test.ts', BUG)], (repo) => {
    const base = commit(repo);
    assert.deepEqual(unplantedNews(repo, base, ['SCARS.json']), []);
    save(repo, [row('OLD', 'src/catches.test.ts'), row('KEPT', 'src/catches.test.ts'), row('NEW', 'src/catches.test.ts')]);
    assert.deepEqual(unplantedNews(repo, base, ['SCARS.json']).map((x) => x.split('. Fix')[0]), ['KEPT lost its plant', 'NEW: new, with no plant']);
    save(repo, [row('OLD', 'src/catches.test.ts'), row('KEPT', 'src/catches.test.ts', BUG), row('NEW', 'src/catches.test.ts', BUG)]);
    assert.deepEqual(unplantedNews(repo, base, ['SCARS.json']), []);
    assert.throws(() => unplantedNews(repo, 'no-such-ref', ['SCARS.json']), /is not a commit/);
    writeFileSync(join(repo, 'more.json'), ledger([row('NEW', 'src/catches.test.ts')]));
    const two = unplantedNews(repo, base, ['SCARS.json', 'more.json']).join('\n');
    assert.match(two, /^more\.json#NEW: new, with no plant/, 'a second ledger goes by its own name');
  });
});

test('against a base, only a changed row, planted file or file the guard loads is tried', () => {
  withRepo([row('A', 'src/catches.test.ts', BUG), row('B', 'src/hollow.test.ts', { ...BUG, file: 'src/other.ts' })], (repo) => {
    writeFileSync(join(repo, 'src/other.ts'), PAY);
    writeFileSync(join(repo, 'src/deep.ts'), 'export const same = 1;\n');
    writeFileSync(join(repo, 'src/helper.ts'), "export { same } from './deep.ts';\n");
    writeFileSync(join(repo, 'src/catches.test.ts'), `import './helper.ts';\n${CATCHES}`);
    const base = commit(repo), near = (): readonly string[] => touchedSince(repo, base, readLedgers(repo, ['SCARS.json']), ['SCARS.json']).map((s) => s.key);
    assert.deepEqual(near(), []);
    writeFileSync(join(repo, 'src/pay.ts'), `${PAY}// touched\n`);
    assert.deepEqual(near(), ['A']);
    writeFileSync(join(repo, 'src/hollow.test.ts'), `${HOLLOW}// touched\n`);
    assert.deepEqual(near(), ['A', 'B']);
    writeFileSync(join(repo, 'src/pay.ts'), PAY);
    writeFileSync(join(repo, 'src/hollow.test.ts'), HOLLOW);
    assert.deepEqual(near(), []);
    writeFileSync(join(repo, 'src/deep.ts'), 'export const same = 2;\n');
    assert.deepEqual(near(), ['A'], 'a file its guard loads through another');
    const direct = (): readonly string[] =>
      touchedSince(repo, base, readLedgers(repo, ['SCARS.json']), ['SCARS.json'], true).map((s) => s.key);
    assert.deepEqual(direct(), [], 'direct leaves that to the full run');
    writeFileSync(join(repo, 'src/deep.ts'), 'export const same = 1;\n');
    git(repo, 'rm', '-q', '--cached', 'src/deep.ts');
    git(repo, 'commit', '-qm', 'a file git was never told of');
    assert.deepEqual(touchedSince(repo, 'HEAD', readLedgers(repo, ['SCARS.json']), ['SCARS.json']).map((s) => s.key), ['A'], 'new here, and not added yet');
    git(repo, 'add', '.');
    writeFileSync(join(repo, 'src/hollow.test.ts'), `import './built.js';\n${HOLLOW}`);
    git(repo, 'commit', '-qam', 'a guard that loads what cannot be followed');
    assert.deepEqual(touchedSince(repo, 'HEAD', readLedgers(repo, ['SCARS.json']), ['SCARS.json']).map((s) => s.key), ['B'], 'it may be what changed');
    writeFileSync(join(repo, 'src/hollow.test.ts'), HOLLOW);
    git(repo, 'commit', '-qam', 'back');
    writeFileSync(join(repo, 'src/other.ts'), `${PAY}// touched\n`);
    assert.deepEqual(direct(), ['B'], 'a planted file');
    writeFileSync(join(repo, 'src/catches.test.ts'), `${CATCHES}// touched\n`);
    assert.deepEqual(direct(), ['A', 'B'], 'a guard');
  });
});

test('the command: 0 when every bug is caught, 1 on a hollow guard or a debt, 2 on a flag it cannot use', () => {
  withRepo([row('REAL', 'src/catches.test.ts', BUG)], (repo) => {
    const run = (...args: readonly string[]) => spawnSync(process.execPath, [CLI, '--repo', repo, ...args], { encoding: 'utf8' });
    const green = run('--replant', '--jobs', '1');
    assert.equal(green.status, 0, green.stdout + green.stderr);
    assert.match(green.stdout, /PASS old bugs put back: 1 of 1 caught by their guard; 1 of 1 rows carry their bug/);
    const base = commit(repo);
    save(repo, [row('REAL', 'src/catches.test.ts', BUG), row('NEW', 'src/catches.test.ts')]);
    const owed = run('--replant', '--base', base, '--jobs', '1');
    assert.equal(owed.status, 1);
    assert.match(owed.stdout, /OWED {3}NEW: new, with no plant/);
    save(repo, [row('HOLLOW', 'src/hollow.test.ts', BUG)]);
    const hollow = run('--replant', '--jobs', '1');
    assert.equal(hollow.status, 1);
    assert.match(hollow.stdout, /MISSED HOLLOW \(src\/hollow\.test\.ts\): stayed green with its own bug back/);
    // The same with every old bug run: a full run also refuses the debt, and --touched leaves out what did not change.
    save(repo, [row('REAL', 'src/catches.test.ts', BUG)]);
    const near = run('--replant', '--base', base, '--touched');
    assert.equal(near.status, 0, near.stdout + near.stderr);
    assert.match(near.stdout, /0 of 0 caught by their guard; 1 of 1 rows carry their bug; only what changed since/);
    assert.equal(run('--replant', '--base', 'last-release').status, 2, 'no release to compare with');
    git(repo, 'tag', 'v1.0.0');
    assert.match(run('--replant', '--base', 'last-release', '--jobs', '1').stdout, /PASS old bugs put back: 1 of 1 .* rows carry their bug\n$/);
    save(repo, [row('REAL', 'src/catches.test.ts', BUG), row('NEW', 'src/catches.test.ts')]);
    const since = run('--replant', '--base', 'last-release', '--touched', '--direct', '--json');
    assert.deepEqual([since.status, /"debts": \[\n {4}"NEW: new, with no plant/.test(since.stdout)], [1, true], since.stdout + since.stderr);
    writeFileSync(join(repo, 'more.json'), ledger([row('REAL', 'src/hollow.test.ts', BUG)]));
    const both = run('--replant', '--ledger', 'SCARS.json', '--ledger', 'more.json', '--only', 'more.json#REAL', '--timeout', '60');
    assert.match(both.stdout, /^MISSED more\.json#REAL .*\nFAIL old bugs put back: 0 of 1 caught by their guard; 2 of 3 rows/);
    for (const [flag, ...value] of [['--ledger', 'x'], ['--base', 'x'], ['--touched'], ['--direct'], ['--only', 'x'], ['--mode', 'auto'],
      ['--cache-dir', 'x'], ['--cache-read-only'], ['--jobs', '1'], ['--timeout', '1']]) {
      const alone = run(String(flag), ...value);
      assert.deepEqual([alone.status, alone.stderr.split('\n')[0]], [2, `siso-scar-guards: ${String(flag)} needs --replant`]);
    }
    for (const args of [['--touched'], ['--base', base, '--direct'], ['--mode', 'schemata'], ['--cache-dir', ''], ['--cache-read-only'],
      ['--jobs', '0'], ['--only', 'NOPE'], ['--base', 'nope'], ['--ledger', 'none.json']]) {
      assert.equal(run('--replant', ...args).status, 2, args.join(' '));
    }
  });
});

test('--mode auto and --cache-dir isolate disk writes, replay cached verdicts, and keep --guards sound', () => {
  const cache = mkdtempSync(join(tmpdir(), 'siso-replant-cache-'));
  try {
    withRepo([row('REAL', 'src/catches.test.ts', BUG), row('HOLLOW', 'src/hollow.test.ts', BUG), row('FOLDER', 'src/folder.test.ts', BUG)], (repo) => {
      writeFileSync(join(repo, 'src/folder.test.ts'), `${HEAD}import { writeFileSync } from 'node:fs';\n`
        + `test('writes', () => { writeFileSync('written.txt', 'x'); assert.notEqual(process.cwd(), ${JSON.stringify(repo)}); });\n`);
      const rows = readLedgers(repo, ['SCARS.json']);
      const first = replantScars(repo, rows, undefined, { jobs: 2, mode: 'auto', cacheDir: cache });
      assert.deepEqual(first.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught'], ['HOLLOW', 'missed'], ['FOLDER', 'missed']]);
      assert.equal(existsSync(join(repo, 'written.txt')), false, 'disk-writing guard fell back to an isolated clone');
      assert.equal(existsSync(join(repo, '.out')), false, 'cache lives outside the repo');
      assert.equal(readFileSync(join(repo, 'src/pay.ts'), 'utf8'), PAY);
      const entries = readdirSync(cache);
      assert.ok(entries.length >= 3 && entries.includes('killers.json'), `expected cached verdicts and killers.json, got ${entries.join(',')}`);
      const second = replantScars(repo, rows, undefined, { jobs: 2, mode: 'auto', cacheDir: cache });
      assert.deepEqual(second.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught'], ['HOLLOW', 'missed'], ['FOLDER', 'missed']]);
      assert.deepEqual(second.clean, {}, 'cached replay did not fabricate fresh baseline verdicts');
      save(repo, [row('REAL', 'src/catches.test.ts', BUG)]);
      const cli = spawnSync(process.execPath, [CLI, '--replant', '--guards', '--repo', repo, '--mode', 'auto', '--cache-dir', cache, '--jobs', '1'],
        { encoding: 'utf8' });
      assert.equal(cli.status, 0, cli.stdout + cli.stderr);
      assert.match(cli.stdout, /PASS scar guards: 1\/1 executed/);
    });
  } finally { rmSync(cache, { recursive: true, force: true }); }
});

function snapshotCache(root: string, rel = ''): string[] {
  const dir = rel === '' ? root : join(root, rel);
  const out: string[] = [];
  for (const name of readdirSync(dir).toSorted()) {
    const child = rel === '' ? name : `${rel}/${name}`;
    const st = lstatSync(join(root, child));
    if (st.isDirectory()) {
      out.push(`d:${child}`);
      out.push(...snapshotCache(root, child));
    } else {
      out.push(`f:${child}:${String(st.size)}:${String(st.mtimeMs)}`);
    }
  }
  return out;
}

test('--cache-read-only replays warm 0o555 caches, handles missing cache dirs, and catches misses with zero writes', () => {
  const cache = mkdtempSync(join(tmpdir(), 'siso-replant-ro-cache-'));
  const missingCache = join(tmpdir(), `siso-replant-ro-missing-${String(process.pid)}-${String(Date.now())}`);
  try {
    withRepo([row('REAL', 'src/catches.test.ts', BUG)], (repo) => {
      const rows = readLedgers(repo, ['SCARS.json']);
      const warmed = replantScars(repo, rows, undefined, { jobs: 1, mode: 'auto', cacheDir: cache });
      assert.deepEqual(warmed.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught']]);
      assert.equal(warmed.clean['src/catches.test.ts']?.pass, 1, 'warm run executed the guard');
      const before = snapshotCache(cache);
      assert.ok(before.length >= 2 && before.some((e) => e.startsWith('f:killers.json:')), `expected warm cache entries, got ${before.join(',')}`);

      // (b) 0o555 warm cache hit with zero writes (library + CLI)
      chmodSync(cache, 0o555);
      try {
        const hit = replantScars(repo, rows, undefined, { jobs: 1, mode: 'auto', cacheDir: cache, cacheReadOnly: true });
        assert.deepEqual(hit.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught']]);
        assert.deepEqual(hit.clean, {}, 'read-only cache hit did not re-run the guard');
        assert.deepEqual(snapshotCache(cache), before, 'read-only cache hit wrote nothing to cacheDir');

        const cliHit = spawnSync(
          process.execPath,
          [CLI, '--replant', '--repo', repo, '--mode', 'auto', '--cache-dir', cache, '--cache-read-only', '--jobs', '1'],
          { encoding: 'utf8' });
        assert.equal(cliHit.status, 0, cliHit.stdout + cliHit.stderr);
        assert.deepEqual(snapshotCache(cache), before, 'CLI read-only cache hit wrote nothing to cacheDir');

        // (c) Non-existent cacheDir with --cache-read-only treats as all misses and never creates cacheDir
        assert.equal(existsSync(missingCache), false);
        const missDir = replantScars(repo, rows, undefined, { jobs: 1, mode: 'auto', cacheDir: missingCache, cacheReadOnly: true });
        assert.deepEqual(missDir.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught']]);
        assert.equal(missDir.clean['src/catches.test.ts']?.pass, 1, 'missing read-only cache ran the real guard');
        assert.equal(existsSync(missingCache), false, 'missing read-only cacheDir was never created');

        // (d) File edit forces a cache miss against existing 0o555 cacheDir: real guard runs, catches bug, writes nothing
        writeFileSync(join(repo, 'src/pay.ts'), `${PAY}// cache miss\n`);
        const missRo = replantScars(repo, rows, undefined, { jobs: 1, mode: 'auto', cacheDir: cache, cacheReadOnly: true });
        assert.deepEqual(missRo.rows.map((x) => [x.scar, x.status]), [['REAL', 'caught']]);
        assert.equal(missRo.clean['src/catches.test.ts']?.pass, 1, 'cache miss ran the real guard');
        assert.deepEqual(snapshotCache(cache), before, 'read-only cache miss wrote nothing to cacheDir');
      } finally {
        chmodSync(cache, 0o755);
      }
    });
  } finally {
    rmSync(cache, { recursive: true, force: true });
    rmSync(missingCache, { recursive: true, force: true });
  }
});
