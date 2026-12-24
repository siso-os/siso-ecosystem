import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { generate } from './auto-gen.ts';
import { categories, lower } from './categories.ts';
import type { Manifest, Probe, Reading } from './categories.ts';
import { context, json, multiplier, readHistory } from './history.ts';
import type { Snapshot } from './history.ts';
import { measure } from './measure.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bench-spec-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function put(root: string, path: string, data: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), data);
}
function seed(root: string) {
  put(root, 'package.json', json({ name: 'example', type: 'module', version: '2.3.0' }));
  execFileSync('git', ['init', '--quiet', root]);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=bench', '-c', 'user.email=bench', 'commit', '-qm', 'fixture']);
}
const sha = 'a'.repeat(40);
function snap(results: Reading[], version = '2.3.0'): Snapshot {
  return { schema: 'siso.bench-snapshot/2', repo: 'f'.repeat(64), sha, checkout: 'c'.repeat(64), tag: null, dirty: false,
    arch: 'arm64', platform: 'darwin', node: 'v22.23.3',
    host: 'b'.repeat(64), timestamp: '2026-12-10T09:30:00.000Z', version, results };
}
function subset(root: string, ...ids: string[]) {
  const m = generate(root);
  return measure(root, { ...m, probes: m.probes.filter(p => ids.includes(p.id)) }, sha);
}
function row(rows: Reading[], id: string) {
  const r = rows.find(v => v.id === id);
  assert.ok(r);
  return r;
}
const installed = resolve(import.meta.dirname, '../..');
const live = process.env['SISO_BENCH_TEST_REPO'] ?? installed;

test('custom discovery includes nested bench files and executes the source', t => {
  const root = fixture(t);
  put(root, 'packages/t/deep/sample.bench.ts', 'process.exitCode = 17;\n');
  put(root, 'packages/t/dist/include.bench.ts', 'process.exitCode = 0;\n');
  const ids = generate(root).probes.filter(p => p.id.startsWith('custom/')).map(p => p.id);
  assert.deepEqual(ids, ['custom/packages/t/deep/sample.bench.ts', 'custom/packages/t/dist/include.bench.ts']);
  const results = subset(root, ...ids);
  assert.equal(results[0]?.exitCode, 17);
  assert.equal(results[0]?.value, null);
  assert.ok((results[1]?.samples.length ?? 0) === 3);
});
test('file probes count real bugs, bounded recall, source lines and the independent LOC ceiling', t => {
  const root = fixture(t);
  put(root, 'bugs.json', '{"bugs":[{},{}]}');
  put(root, 'bypass.json', '{"caught":2,"total":4}');
  put(root, 'shape-budget.json', '{"sourceLines":95}');
  put(root, 'packages/a/src.ts', 'export {};\n\n');
  put(root, 'packages/a/src.test.ts', 'export {};\n');
  seed(root);
  const rows = subset(root, 'open-regressions', 'bypass-recall', 'bypass-caught', 'non-test-source-loc', 'shape-loc-ceiling');
  assert.deepEqual(rows.map(r => r.value), [2, 50, 2, 2, 95]);
  assert.equal(multiplier(snap(rows), snap(rows), row(rows, 'bypass-recall')), null);
  const success = (total: number) => put(root, 'bypass.json', json({ caught: 2, total, sha, scope: 'fixed battery', exitCode: 0 }));
  success(4);
  const pinned = subset(root, 'bypass-recall');
  assert.equal(multiplier(snap(pinned), snap(pinned), row(pinned, 'bypass-recall')), 1);
  success(8);
  const different = subset(root, 'bypass-recall');
  assert.equal(multiplier(snap(pinned), snap(different), row(different, 'bypass-recall')), null);
  put(root, 'bypass.json', '{"caught":1,"total":0}');
  assert.equal(subset(root, 'bypass-recall')[0]?.status, 'FAILED');
});
test('a skipped-only test file yields a failed sample despite a zero process exit', t => {
  const root = fixture(t);
  put(root, 's.test.ts', "import test from 'node:test'; test.skip('unused', () => {});\n");
  const probe: Probe = { id: 'smoke', category: 'test-duration', polarity: lower, unit: 'ms',
    recipe: { kind: 'command', argv: ['node', '--test', '--test-reporter=tap', 's.test.ts'], metric: 'tap-ms' } };
  const manifest: Manifest = { schema: 'siso.bench-auto-manifest/2', categories, probes: [probe] };
  assert.equal(measure(root, manifest, sha)[0]?.status, 'FAILED');
});
test('the expected assertion failure measures the diagnostic channel and refuses a red-exit multiplier', t => {
  const results = subset(fixture(t), 'red-test-output');
  const r = row(results, 'red-test-output');
  assert.ok(r.value && r.value > 0);
  assert.equal(r.exitCode, 1);
  assert.equal(multiplier(snap(results), snap(results), r), null);
});
test('record, scan, run, gaps and coverage use the CLI entry points and keep artifacts outside the measured tree', t => {
  const dir = fixture(t), repo = join(dir, 'repo'), out = join(dir, 'output');
  put(repo, 'packages/demo/demo.bench.ts', 'process.exitCode = 9;\n');
  seed(repo);
  const c = context(repo);
  assert.equal(c.version, '2.3.0');
  assert.equal(c.dirty, false);
  function cli(mode: string, ...more: string[]) {
    const bin = join(import.meta.dirname, 'bin/siso-bench-matrix.ts');
    return spawnSync(process.execPath, [bin, '--repo', repo, '--mode', mode, '--out-dir', out, ...more], { cwd: dir, encoding: 'utf8' });
  }
  let run = cli('scan', '--json');
  assert.equal(run.status, 0);
  assert.equal(run.stdout, readFileSync(join(out, 'BENCH-AUTO-MANIFEST.json'), 'utf8'));
  run = cli('record', '--json');
  assert.equal(run.status, 1);
  assert.equal(run.stdout, readFileSync(join(out, 'BENCH-COVERAGE.json'), 'utf8'));
  assert.equal(readHistory(join(out, 'HISTORY.jsonl'))[0]?.sha, c.sha);
  assert.equal(cli('coverage', '--json').stdout, run.stdout);
  assert.equal(cli('run').status, 1);
  assert.equal(cli('gaps', '--json').status, 0);
  run = cli('coverage');
  assert.equal(run.status, 0);
  assert.ok(Buffer.byteLength(run.stdout) <= 1500);
  assert.equal(context(repo).dirty, false);
});

test('uncommitted content changes the checkout fingerprint even while HEAD and dirty flag stay fixed', t => {
  const root = fixture(t);
  seed(root);
  put(root, 'source.ts', 'export const n = 1;');
  const a = context(root);
  put(root, 'source.ts', 'export const n = 2;');
  const b = context(root);
  assert.equal(a.sha, b.sha);
  assert.equal(a.dirty, true);
  assert.equal(b.dirty, true);
  assert.notEqual(a.checkout, b.checkout);
});

test('Crater measures disposable consumers and fails closed on a red candidate', t => {
  const ids = ['crater-consumers', 'copied-skill-refused', 'w7-clean'];
  assert.deepEqual(subset(live, ...ids).map(r => r.value), [100, 100, 100]);
  const root = fixture(t);
  put(root, 'packages/kit/crater.ts', 'export const runCrater = () => ({ ok: false, checks: [] });');
  assert.deepEqual(subset(root, ...ids).map(r => r.status), ['FAILED', 'FAILED', 'FAILED']);
});
