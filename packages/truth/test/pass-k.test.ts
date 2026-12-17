import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  // A red shard must fail closed
  const red = join(dir, 'red.json');
  assert.equal(run(repo("test('a', () => { throw new Error('fail'); });"), '--k', '1', '--tree', 'tree-m', '--out', red).status, 1);
  const withRed = run(dir, '--merge', `${p1},${p2},${red}`, '--k', '3', '--tree', 'tree-m');
  assert.equal(withRed.status, 1);
  assert.equal(withRed.body.ok, false);
});
