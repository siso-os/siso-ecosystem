import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/siso-pass-k.ts', import.meta.url));
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function repo(testBody: string): string {
  const d = mkdtempSync(join(tmpdir(), 'siso-pass-k-'));
  dirs.push(d);
  writeFileSync(join(d, 'package.json'), JSON.stringify({ scripts: { test: 'node --test t.test.ts' } }));
  writeFileSync(join(d, 't.test.ts'), `import { test } from 'node:test';\n${testBody}\n`);
  return d;
}

function run(dir: string, ...args: string[]): { status: number | null; stderr: string; body: { ok: boolean; k: number; tree: string | null; runs: { ok: boolean; reason: string }[]; quarantine: unknown[] } } {
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  const r = spawnSync(process.execPath, [BIN, '--repo', dir, '--json', ...args], { encoding: 'utf8', env });
  return { status: r.status, stderr: r.stderr, body: JSON.parse(r.stdout) as never };
}

test('PASS^3 on a clean suite: three green runs and the receipt shape the router reads', () => {
  const r = run(repo("test('a', () => {});"), '--k', '3', '--tree', 'tree-9');
  assert.equal(r.status, 0);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.tree, 'tree-9');
  assert.equal(r.body.runs.length, 3);
  assert.deepEqual(r.body.quarantine, []);
});

test('a skipped test is not a pass, and a red run stops the loop and prints failure output to stderr', () => {
  const skipped = run(repo("test('a', { skip: true }, () => {});"), '--k', '3');
  assert.equal(skipped.status, 1);
  assert.match(skipped.body.runs[0]?.reason ?? '', /skipped/);
  const red = run(repo("test('a', () => { throw new Error('boom-sentinel-failure'); });"), '--k', '3');
  assert.equal(red.status, 1);
  assert.equal(red.body.runs.length, 1);
  assert.match(red.stderr, /boom-sentinel-failure/, 'failing run prints tail of output to stderr');
});

test('--parallel: k green runs side by side, each in a clone of HEAD; a dirty tree or a non-repo is refused', () => {
  const dir = repo("test('a', () => {});");
  const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  const git = (...a: string[]): void => { assert.equal(spawnSync('git', [...id, ...a], { cwd: dir }).status, 0); };
  const refused = (why: string): void => {
    const env = { ...process.env };
    delete env['NODE_TEST_CONTEXT'];
    assert.equal(spawnSync(process.execPath, [BIN, '--repo', dir, '--k', '3', '--parallel'], { encoding: 'utf8', env }).status, 2, why);
  };
  refused('not a git repo');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'suite');
  symlinkSync(tmpdir(), join(dir, 'node_modules'), 'dir');
  const r = run(dir, '--k', '3', '--parallel');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.body.runs.length, 3);
  assert.ok(r.body.runs.every((x) => x.ok));
  writeFileSync(join(dir, 't.test.ts'), "import { test } from 'node:test';\ntest('a', () => { throw new Error('x'); });\n");
  refused('uncommitted edits would not be in the clones');
});

test('--merge combines k single-run receipts fail-closed on tree/cmd/red/count mismatch', () => {
  const dir = repo("test('a', () => {});");
  const p1 = join(dir, 'r1.json'), p2 = join(dir, 'r2.json'), p3 = join(dir, 'r3.json');
  assert.equal(run(dir, '--k', '1', '--tree', 'tree-m', '--out', p1).status, 0);
  assert.equal(run(dir, '--k', '1', '--tree', 'tree-m', '--out', p2).status, 0);
  assert.equal(run(dir, '--k', '1', '--tree', 'tree-m', '--out', p3).status, 0);
  const ok = run(dir, '--merge', `${p1},${p2},${p3}`, '--k', '3', '--tree', 'tree-m');
  assert.equal(ok.status, 0);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.k, 3);
  assert.equal(ok.body.tree, 'tree-m');
  assert.equal(ok.body.runs.length, 3);
  // Mismatched tree must fail closed
  const badTree = run(dir, '--merge', `${p1},${p2},${p3}`, '--k', '3', '--tree', 'tree-other');
  assert.equal(badTree.status, 1);
  assert.equal(badTree.body.ok, false);
  // Missing shard (count < k) must fail closed
  const short = run(dir, '--merge', `${p1},${p2}`, '--k', '3', '--tree', 'tree-m');
  assert.equal(short.status, 1);
  assert.equal(short.body.ok, false);
  // One receipt named twice is one run, and a receipt that names no tree or command does not match one that does
  const twice = spawnSync(process.execPath, [BIN, '--merge', `${p1},${p2},${p2}`, '--k', '3', '--tree', 'tree-m'], { encoding: 'utf8' });
  assert.equal(twice.status, 2);
  assert.match(twice.stderr, /names a receipt twice/);
  for (const part of [{ tree: null }, { cmd: '' }]) {
    writeFileSync(p3, JSON.stringify({ ...JSON.parse(readFileSync(p2, 'utf8')), ...part }));
    for (const files of [`${p3},${p1}`, `${p1},${p3}`]) assert.equal(run(dir, '--merge', files, '--k', '2').status, 1, JSON.stringify(part));
  }
  // A red shard must fail closed
  const red = join(dir, 'red.json');
  assert.equal(run(repo("test('a', () => { throw new Error('fail'); });"), '--k', '1', '--tree', 'tree-m', '--out', red).status, 1);
  const withRed = run(dir, '--merge', `${p1},${p2},${red}`, '--k', '3', '--tree', 'tree-m');
  assert.equal(withRed.status, 1);
  assert.equal(withRed.body.ok, false);
});

test('--shard names its share in the receipt, and --merge counts a run only when every share ran it', () => {
  // The suite is green only when it is given a share, so a receipt that dropped --shard would be red.
  const dir = repo("test('a', () => {}); test('b', () => {});");
  writeFileSync(join(dir, 'suite.ts'), "import { spawnSync } from 'node:child_process';\nconst i = process.argv.indexOf('--shard');\n"
    + "if (i < 0) process.exit(3);\nconst n = process.argv[i + 1] === '1/2' ? 'a' : 'b';\n"
    + "process.exit(spawnSync(process.execPath, ['--test', `--test-name-pattern=^${n}$`, 't.test.ts'], { stdio: 'inherit' }).status ?? 1);\n");
  const part = (name: string, shard: string): string => {
    const out = join(dir, `${name}.json`);
    const r = run(dir, '--k', '1', '--cmd', 'node suite.ts', '--shard', shard, '--tree', 'tree-s', '--out', out);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([(r.body as { shard?: string }).shard, (r.body as { cmd?: string }).cmd], [shard, 'node suite.ts']);
    return out;
  };
  const a1 = part('a1', '1/2'), a2 = part('a2', '1/2'), b1 = part('b1', '2/2'), b2 = part('b2', '2/2');
  const merge = (k: string, ...files: string[]) => run(dir, '--merge', files.join(','), '--k', k, '--tree', 'tree-s');
  const whole = merge('2', a1, b1, a2, b2);
  assert.equal(whole.status, 0, whole.stderr);
  assert.deepEqual(whole.body.runs.map((r) => [r.ok, r.reason]), [[true, 'green in 2 shares'], [true, 'green in 2 shares']]);
  for (const [why, k, files] of [
    ['one share is missing altogether', '2', [a1, a2]],
    ['one share ran once, the other twice', '2', [a1, a2, b1]],
    ['four receipts are two whole runs, not four', '4', [a1, a2, b1, b2]],
  ] as const) assert.equal(merge(k, ...files).status, 1, why);
  const edited = (change: Record<string, unknown>): string => {
    const f = join(dir, 'edited.json');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(b1, 'utf8')), ...change }));
    return f;
  };
  assert.equal(merge('1', a1, edited({ shard: '2/3' })).status, 1, 'shares of different splits never make a whole');
  assert.equal(merge('1', a1, edited({ shard: 2 })).status, 1, 'a share that is not i/n');
  assert.equal(merge('1', a1, edited({ shard: undefined })).status, 1, 'a whole run beside a share');
  const red = merge('1', a1, edited({ ok: false, runs: [{ exit: 1, ok: false, reason: 'exit 1', tests: 1 }] }));
  assert.deepEqual([red.status, red.body.runs.map((r) => r.reason)], [1, ['exit 1']], 'a red share is a red run');
});
