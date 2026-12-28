// siso-every-test-runs: each case runs the CLI as a real subprocess against a fixture repo built in a temp dir.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../../contract/json.ts';
import { globToRegex, segmentsOf } from '../bin/siso-every-test-runs.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'siso-every-test-runs.ts');
const REG = "import { test } from 'node:test';\ntest('x', () => {});\n";

function tempDir(t: TestContext): string {
  const d = mkdtempSync(join(tmpdir(), 'siso-etr-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
function write(root: string, files: Record<string, unknown>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`);
  }
}
function cli(args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function testRepo(t: TestContext): string {
  const repo = tempDir(t);
  write(repo, {
    'package.json': { scripts: { test: 'node --test test/*.test.ts', 'test:browser': 'node tests/browser/login.ts && node tests/browser/checkout.ts' } },
    'test/a.test.ts': REG, 'test/b.test.ts': REG,
    'tests/browser/login.ts': '', 'tests/browser/checkout.ts': '', 'tests/browser/stray.ts': '',
    'packages/ui/package.json': { scripts: { test: 'vitest run' } }, 'packages/ui/src/button.spec.ts': REG,
    'src/index.ts': '', 'node_modules/dep/x.test.js': REG,
  });
  return repo;
}
function report(out: string): { orphans: string[]; testFiles: number; covered: Record<string, string>; empty: string[] } {
  return parseJson(out) as { orphans: string[]; testFiles: number; covered: Record<string, string>; empty: string[] };
}

test('catches the orphaned tests/browser/stray.ts by exact path', (t) => {
  const repo = testRepo(t);
  const r = cli(['--repo', repo, '--json']);
  assert.equal(r.code, 1, r.out);
  const rep = report(r.out);
  assert.deepEqual(rep.orphans, ['tests/browser/stray.ts']);
  assert.equal(rep.testFiles, 6, 'node_modules is not scanned');
  assert.match(rep.covered['packages/ui/src/button.spec.ts'] ?? '', /vitest defaults/);
  assert.match(cli(['--repo', repo]).out, /ORPHAN tests\/browser\/stray\.ts/);
  assert.equal(cli(['--repo', repo, '--strict']).code, 1);
});

test('manual-tools.json needs owner and reason, and an existing file', (t) => {
  const repo = testRepo(t);
  write(repo, { 'manual-tools.json': { tools: [{ path: 'tests/browser/stray.ts', owner: 'qa', reason: 'needs a human with a real camera' }] } });
  assert.equal(cli(['--repo', repo]).code, 0);
  write(repo, { 'manual-tools.json': { tools: [{ path: 'tests/browser/stray.ts', reason: 'no owner' }] } });
  const r = cli(['--repo', repo]);
  assert.equal(r.code, 1);
  assert.match(r.out, /missing owner/);
  write(repo, { 'manual-tools.json': { tools: [{ path: 'tests/browser/gone.ts', owner: 'qa', reason: 'x' }, { path: 'tests/browser/stray.ts', owner: 'qa', reason: 'x' }] } });
  assert.match(cli(['--repo', repo]).out, /gone\.ts": file does not exist/);
});

test('a test file that registers zero tests fails, and fixtures are not test files', (t) => {
  const repo = testRepo(t);
  write(repo, { 'manual-tools.json': [{ path: 'tests/browser/stray.ts', owner: 'qa', reason: 'by hand' }], 'test/empty.test.ts': '// nothing here\n', 'test/fixtures/planted.test.ts': '' });
  const r = cli(['--repo', repo, '--json']);
  assert.equal(r.code, 1, r.out);
  const rep = report(r.out);
  assert.deepEqual(rep.empty, ['test/empty.test.ts']);
  assert.deepEqual(rep.orphans, []);
  assert.match(cli(['--repo', repo]).out, /EMPTY test\/empty\.test\.ts/);
});

test('the real glob set and a separate opt-in suite are both covered', (t) => {
  const repo = tempDir(t);
  write(repo, {
    'package.json': { scripts: { test: "node --test 'packages/**/*.test.ts' 'bin/**/*.test.ts' 'evals/**/*.test.ts'", crucible: 'node --test test/crucible/*.test.ts' } },
    'packages/a/x.test.ts': REG, 'packages/a/deep/y.test.ts': REG, 'bin/z.test.ts': REG, 'evals/v.test.ts': REG,
    'test/crucible/c.test.ts': REG, 'packages/a/fixtures/f.test.ts': '',
  });
  const r = cli(['--repo', repo, '--json', '--strict']);
  assert.equal(r.code, 0, r.out);
  assert.equal(report(r.out).testFiles, 5);
  write(repo, { 'tests-outside/o.test.ts': REG });
  const bad = cli(['--repo', repo, '--json', '--strict']);
  assert.equal(bad.code, 1, bad.out);
  assert.deepEqual(report(bad.out).orphans, ['tests-outside/o.test.ts']);
  assert.equal(cli(['--repo', repo, '--strict', '--run', 'node --test tests-outside/o.test.ts']).code, 0);
});

test('a workflow run line and a --manifest command cover files too', (t) => {
  const repo = tempDir(t);
  write(repo, {
    '.github/workflows/ci.yml': 'jobs:\n  t:\n    steps:\n      - run: |\n          cd ci && node --test w/*.test.ts\n',
    'ci/w/a.test.ts': REG, 'm/b.test.ts': REG,
    'extra.json': { commands: ['node --test m/b.test.ts'] },
  });
  const without = cli(['--repo', repo, '--json']);
  assert.deepEqual(report(without.out).orphans, ['m/b.test.ts']);
  assert.equal(cli(['--repo', repo, '--manifest', join(repo, 'extra.json')]).code, 0);
});

const runTest = 'node --test a.test.ts';
for (const [name, job, expected] of [
  ['false after run', `    steps:\n      - run: ${runTest}\n        if: false`, 1],
  ['false before run', `    steps:\n      - if: false\n        run: ${runTest}`, 1],
  ['disabled job', `    if: false\n    steps:\n      - run: ${runTest}`, 1],
  ['job condition after steps', `    steps:\n      - run: ${runTest}\n    if: 'false'`, 1],
  ['false expression after block', `    steps:\n      - run: |\n          echo start\n          ${runTest}\n        if: \${{ false }} # disabled`, 1],
  ['active step', `    steps:\n      - run: ${runTest}`, 0],
  ['dynamic condition', `    steps:\n      - if: github.event_name == 'pull_request'\n        run: ${runTest}`, 0],
] as const) {
  test(`strict workflow coverage: ${name}`, (t) => {
    const repo = tempDir(t);
    write(repo, { 'a.test.ts': REG, '.github/workflows/ci.yml': `jobs:\n  check:\n${job}\n` });
    const r = cli(['--repo', repo, '--json', '--strict']);
    assert.equal(r.code, expected, r.out);
    assert.deepEqual(report(r.out).orphans, expected === 1 ? ['a.test.ts'] : []);
  });
}

test('disabled steps and jobs leave active siblings covered', (t) => {
  const repo = tempDir(t);
  write(repo, {
    'a.test.ts': REG, 'b.test.ts': REG,
    '.github/workflows/ci.yml': `---
jobs:
  disabled:
    if: false
    steps:
      - run: node --test a.test.ts
  active:
    steps:
      - if: "false"
        run: node --test a.test.ts
      - run: |
          node --test b.test.ts
`,
  });
  const r = cli(['--repo', repo, '--json', '--strict']);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(report(r.out).orphans, ['a.test.ts']);
  assert.ok(report(r.out).covered['b.test.ts']);
});

test('--json carries tree and orphans, --out writes the same JSON, output dirs are never scanned', (t) => {
  const repo = testRepo(t);
  write(repo, { '.siso/receipts/x.test.ts': REG, 'scratch/y.test.ts': REG, '.out/z.test.ts': REG });
  const out = join(repo, '.siso', 'receipts', 'every-test-runs.json');
  const r = cli(['--repo', repo, '--json', '--tree', 'abc123', '--out', out]);
  const rep = parseJson(r.out) as { tree: string | null; orphans: string[] };
  assert.equal(rep.tree, 'abc123');
  assert.deepEqual(rep.orphans, ['tests/browser/stray.ts']);
  const written = parseJson(readFileSync(out, 'utf8')) as { tree: string | null; orphans: string[] };
  assert.deepEqual(written.orphans, rep.orphans);
  assert.equal((parseJson(cli(['--repo', repo, '--json']).out) as { tree: string | null }).tree, null);
});

test('piped JSON matches the on-disk report for large green and red results', (t) => {
  const repo = testRepo(t);
  const file = join(repo, '.out', 'report.json');
  write(repo, { 'manual-tools.json': [{ path: 'tests/browser/stray.ts', owner: 'qa', reason: 'large'.repeat(120_000) }] });
  for (const expected of [0, 1]) {
    if (expected === 1) write(repo, { 'unbound.test.ts': REG });
    const r = cli(['--repo', repo, '--json', '--out', file]);
    const written = readFileSync(file, 'utf8');
    assert.equal(r.code, expected);
    assert.ok(written.length > 512 * 1024);
    assert.equal(r.out.length, written.length);
    assert.ok(r.out === written);
  }
});

test('usage errors exit 2', () => {
  assert.equal(cli(['--nope']).code, 2);
  assert.equal(cli(['--repo', '/definitely/not/here']).code, 2);
  assert.equal(cli(['--today', 'tomorrow']).code, 2);
});

test('globs and shell segments parse as the covering rules assume', () => {
  assert.ok(globToRegex('a/**/*.test.ts').test('a/b/c/d.test.ts'));
  assert.ok(globToRegex('a/**/*.test.ts').test('a/d.test.ts'));
  assert.ok(!globToRegex('a/*.test.ts').test('a/b/d.test.ts'));
  assert.ok(globToRegex('x/{p,q}.ts').test('x/q.ts'));
  assert.deepEqual(segmentsOf('cd a && node --test "b c/*.ts" | tee out'), [['cd', 'a'], ['node', '--test', 'b c/*.ts'], ['tee', 'out']]);
});
