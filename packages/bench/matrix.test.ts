import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { IMPROVEMENT_REL, PACKET_SCHEMA, promote } from '../compound/index.ts';
import { evaluateCandidate, parseGoal } from '../evolve/index.ts';
import { generate } from './auto-gen.ts';
import { categories, categoryIds, higher, lower, object, parsed } from './categories.ts';
import type { Manifest, Probe, Reading } from './categories.ts';
import { coverage } from './coverage.ts';
import { appendSnapshot, context, json, multiplier, readHistory } from './history.ts';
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
const clockRow: Reading = { id: 'lint', category: 'inner-loop-speed', unit: 'ms', polarity: lower,
  scope: 'test-scope', status: 'MEASURED', value: 100, exitCode: 0, samples: [], detail: 'local sample' };
const quality: Reading = { ...clockRow, id: 'catch', category: 'review-catch-rate', unit: '%', polarity: higher, value: 50 };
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

test('live ecosystem discovery is byte-stable, contains all categories and measures the real boot packet', () => {
  const m = generate(live);
  assert.equal(json(m), json(generate(live)));
  assert.deepEqual(new Set(m.probes.map(p => p.category)), new Set(categoryIds));
  assert.equal(categoryIds.length, 10);
  assert.equal(new Set(m.probes.map(p => p.id)).size, m.probes.length);
  assert.equal(m.probes.filter(p => p.id.endsWith('/fast-smoke')).length, 3);
  const boot = row(subset(live, 'boot-packet'), 'boot-packet');
  const bytes = ['AGENTS.md', 'REPO-MAP.md'].map(p => readFileSync(join(live, p)).byteLength).reduce((a, b) => a + b) + 1;
  assert.equal(boot.value, Math.ceil(bytes / 4));
});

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
test('top packages and per-package cohort selection are repeatable on ties', t => {
  const root = fixture(t);
  for (const p of ['z', 'b', 'a', 'c']) {
    put(root, 'packages/' + p + '/index.ts', 'export {};\n');
    put(root, 'packages/' + p + '/index.test.ts', 'export {};\n');
  }
  const m = generate(root);
  assert.deepEqual(m.probes.filter(p => p.id.endsWith('/fast-smoke')).map(p => p.id), ['a/fast-smoke', 'b/fast-smoke', 'c/fast-smoke']);
  assert.ok(m.probes.some(p => p.id === 'a/lint-1f') && m.probes.some(p => p.id === 'a/ast-grep-1f'));
});
test('lower-is-better uses previous / current, independently against the baseline version', () => {
  const first = snap([clockRow]), middle = snap([{ ...clockRow, value: 50 }], '2.4.0'), last = snap([{ ...clockRow, value: 20 }], '2.5.0');
  const report = coverage(last, [first, middle], '2.3.0');
  assert.deepEqual(report.comparisons, [{ id: 'lint', previous: 2.5, baseline: 5 }]);
  assert.equal(report.categories['inner-loop-speed']?.bestMultiplier, 5);
  assert.equal(coverage(last, [first, middle], 'absent').baseline, null);
});
test('higher-is-better uses current / previous and can express real zero gain', () => {
  assert.equal(multiplier(snap([quality]), snap([quality]), { ...quality, value: 75 }), 1.5);
  assert.equal(multiplier(snap([quality]), snap([quality]), { ...quality, value: 0 }), 0);
  assert.equal(multiplier(snap([{ ...quality, value: 0 }]), snap([quality]), quality), null);
});
test('different host, runtime, repo, missing SHA or changed workload cannot produce a multiplier', () => {
  const old = snap([clockRow]);
  for (const changed of [{ arch: 'x64' }, { host: 'other' }, { platform: 'linux' }, { node: 'v24' }, { repo: 'elsewhere' }, { sha: null }]) {
    assert.equal(multiplier(old, { ...old, ...changed }, clockRow), null);
  }
  const mutations: Partial<Reading>[] = [{ scope: 'two files' }, { unit: 'count' }, { polarity: higher }, { category: 'test-duration' }];
  for (const changed of mutations) {
    assert.equal(multiplier(old, old, { ...clockRow, ...changed }), null);
  }
});
test('unexpected red exits invalidate the metric and fail the ratchet even on the first observation', () => {
  const red: Reading = { ...clockRow, value: null, status: 'FAILED', exitCode: 7 };
  const s = snap([red]);
  assert.equal(multiplier(snap([clockRow]), s, red), null);
  assert.equal(multiplier(s, snap([clockRow]), clockRow), null);
  assert.equal(coverage(s, []).categories['inner-loop-speed']?.regressions[0]?.reason, 'red exit');
});
test('a zero-denominator regression and a disappeared probe both fail closed', () => {
  const old = snap([{ ...clockRow, value: 0 }, quality]);
  const c = coverage(snap([clockRow]), [old]);
  assert.equal(c.comparisons[0]?.previous, 0);
  assert.equal(c.categories['inner-loop-speed']?.regressions[0]?.reason, 'value regressed');
  assert.equal(c.categories['review-catch-rate']?.regressions[0]?.reason, 'lost measurement');
  assert.equal(c.categories['inner-loop-speed']?.regressions[0]?.factor, null);
});
test('gap radar is deterministic, prioritizes regressions and surfaces zero-coverage categories', () => {
  const s = snap([{ ...clockRow, value: 140 }]);
  const c = coverage(s, [snap([clockRow])]);
  assert.equal(c.top5.length, 5);
  assert.equal(c.top5[0]?.probe, 'lint');
  assert.equal(c.top5[0]?.kind, 'regression');
  assert.match(c.top5[0]?.message ?? '', /1\.40x/);
  assert.ok(c.top5.slice(1).every(t => t.kind === 'gap'));
  assert.equal(json(c), json(coverage(s, [snap([clockRow])])));
});
test('unavailable evidence has a null value, zero measured coverage, and an actionable gap', t => {
  const rows = subset(fixture(t), 'iterations', 'verified', 'reverted', 'net-delta');
  const c = coverage(snap(rows), []).categories['self-iteration'];
  assert.ok(rows.every(r => r.status === 'UNMEASURED' && r.value === null));
  assert.ok(coverage(snap(rows), []).unmeasuredCategories.includes('self-iteration'));
  assert.deepEqual([c?.count, c?.unmeasured, c?.measured, c?.coveragePct], [4, 4, 0, 0]);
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
test('a timestamped log distinguishes verified, reverted and signed mean net delta', t => {
  const root = fixture(t);
  const entries = ['verified', 'reverted'].map((status, i) => ({ status, timestamp: '2026-12-10T01:00:00Z', netDeltaPct: i ? -10 : 30 }));
  put(root, 'IMPROVEMENT-LOG.jsonl', entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const rows = subset(root, 'iterations', 'net-delta', 'reverted', 'verified');
  assert.deepEqual(rows.map(r => r.value), [2, 10, 1, 1]);
  assert.deepEqual(rows.map(r => r.unit), ['count', '%', 'count', 'count']);
  assert.deepEqual(rows.map(r => r.polarity), [higher, higher, lower, higher]);
  appendFileSync(join(root, 'IMPROVEMENT-LOG.jsonl'), JSON.stringify({ ...entries[0], status: 'invalid' }) + '\n');
  assert.equal(subset(root, 'verified')[0]?.status, 'FAILED');
});
test('iteration counts reconcile real KEEP, REVERT and pending records, including mirrored entries', t => {
  const root = fixture(t), tsUtc = '2026-12-10T01:00:00Z';
  const goal = parseGoal({ id: 'build', title: 'Faster build', domain: 'bench', metric: 'duration', unit: 'ms', direction: 'min',
    baseline: 100, physicalFloor: 1, currentBest: 100, minGainPct: 5, roiWeight: 1, oracleCmd: ['test'], benchCmd: ['bench'],
    antiCheatChecks: { minTests: 1, zeroSkips: true, requiredMutantKills: 0, forbidPathGlobs: [] } });
  const oracle = () => ({ ok: true, tests: 1, pass: 1, fail: 0, skipped: 0, mutantKills: 0, detail: 'green' });
  const run = (hypothesisId: string, value: number) => evaluateCandidate({
    goal, hypothesisId, hypothesisSummary: hypothesisId, candidateDiffFiles: ['src/build.ts'], tombstones: [],
  }, { oracle, bench: () => value }, () => new Date(tsUtc));
  const keep = run('cache', 80).improvement, revert = run('batch', 110).tombstone;
  assert.ok(keep && revert);
  const packet = { schema: PACKET_SCHEMA, producedAtUtc: tsUtc, agentRole: 'bench', taskId: 'task-build', sourceSha256: 'a'.repeat(64),
    ideas: [], corpusAtoms: [], beads: [], benchSamples: [],
    selfIterations: [{ tsUtc, friction: 'Repeated builds', fixPath: 'src/build.ts', verifyCmd: 'test', expectedGain: '50%' }] };
  assert.equal(promote(packet, root, { nowUtc: tsUtc }).iterationsLogged, 1);
  const ids = ['iterations', 'net-delta', 'pending', 'reverted', 'verified'];
  assert.deepEqual(subset(root, ...ids).map(r => r.value), [1, null, 1, 0, 0]);
  put(root, 'EVOLVE-TOMBSTONES.jsonl', JSON.stringify(revert) + '\n');
  assert.deepEqual(subset(root, ...ids).map(r => r.value), [2, null, 1, 1, 0]);
  const pending = parsed(readFileSync(join(root, IMPROVEMENT_REL), 'utf8'));
  assert.ok(object(pending));
  const log = [{ ...pending, taskId: 'mirror' }, keep, { ...keep, owner: 'mirror' }];
  put(root, 'IMPROVEMENT-LOG.jsonl', log.map(e => JSON.stringify(e)).join('\n') + '\n');
  assert.deepEqual(subset(root, ...ids).map(r => r.value), [3, 20, 1, 1, 1]);
  const resolved = { ...pending, status: 'verified', goalId: goal.id, metric: goal.metric, unit: goal.unit, netDeltaPct: 10 };
  appendFileSync(join(root, 'IMPROVEMENT-LOG.jsonl'), JSON.stringify(resolved) + '\n');
  assert.deepEqual(subset(root, ...ids).map(r => r.value), [3, 15, 0, 1, 2]);
  appendFileSync(join(root, 'EVOLVE-TOMBSTONES.jsonl'), JSON.stringify({ ...revert, goalId: 'other' }) + '\n');
  assert.deepEqual(subset(root, ...ids).map(r => r.value), [4, 15, 0, 2, 2]);
  appendFileSync(join(root, 'EVOLVE-TOMBSTONES.jsonl'), '{}\n');
  assert.equal(row(subset(root, 'reverted'), 'reverted').status, 'FAILED');
});
test('net deltas compare only within a metric and unit, retaining separate means for mixed evidence', t => {
  const root = fixture(t), at = '2026-12-10T01:00:00Z';
  const sample = (metric: string, unit: string, netDeltaPct: number) => JSON.stringify({ at, status: 'verified', metric, unit, netDeltaPct }) + '\n';
  const read = (data: string) => {
    put(root, 'IMPROVEMENT-LOG.jsonl', data);
    return row(subset(root, 'net-delta'), 'net-delta');
  };
  const ms = sample('build', 'ms', 10) + sample('build', 'ms', 30), bytes = sample('size', 'bytes', -5);
  const first = read(ms), second = read(bytes);
  assert.equal(first.value, 20);
  assert.equal(second.value, -5);
  assert.notEqual(first.scope, second.scope);
  const mixed = read(ms + bytes);
  assert.equal(mixed.status, 'UNMEASURED');
  assert.equal(mixed.value, null);
  assert.match(mixed.detail, /build.*20%/);
  assert.match(mixed.detail, /size.*-5%/);
  assert.equal(read(ms + sample('build', 's', 90)).status, 'UNMEASURED');
});
test('an external receipt is bound to commit, scope, exit and a nonempty denominator', t => {
  const root = fixture(t);
  const probe = { scope: 'two consumers', exitCode: 0, passed: 1, total: 2 };
  const make = (head: string, exitCode: number) => put(root, 'BENCH-EVIDENCE.json', json({
    schema: 'siso.bench-evidence/1', sha: head, probes: { 'selective-skip': { ...probe, exitCode } },
  }));
  make(sha, 0);
  assert.equal(subset(root, 'selective-skip')[0]?.value, 50);
  make('f'.repeat(40), 0);
  assert.equal(subset(root, 'selective-skip')[0]?.status, 'UNMEASURED');
  make(sha, 8);
  assert.equal(subset(root, 'selective-skip')[0]?.exitCode, 8);
});
test('history appends, round-trips across versions and detects body tampering and torn lines', t => {
  const root = fixture(t), path = join(root, 'HISTORY.jsonl');
  const a = snap([quality]), b = snap([clockRow], '2.4.0');
  appendSnapshot(path, a);
  const prefix = readFileSync(path, 'utf8');
  appendSnapshot(path, b);
  assert.ok(readFileSync(path, 'utf8').startsWith(prefix));
  assert.deepEqual(readHistory(path), [a, b]);
  const name = readdirSync(path + '.d')[0];
  assert.ok(name);
  appendFileSync(join(path + '.d', name), ' ');
  assert.throws(() => readHistory(path), /digest/);
  writeFileSync(path, '{}');
  assert.throws(() => readHistory(path), /incomplete/);
});
test('schema lock refuses missing provenance, duplicate IDs, nonfinite or green-with-red-exit readings', t => {
  const path = join(fixture(t), 'HISTORY.jsonl');
  for (const bad of [snap([quality, quality]), { ...snap([quality]), sha: null }, snap([{ ...quality, exitCode: 1 }]),
    snap([{ ...quality, value: Infinity }]), { ...snap([quality]), extra: true }]) assert.throws(() => appendSnapshot(path, bad), /schema/);
  assert.equal(existsSync(path), false);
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


test('innovation headroom is bounded by the unit ceiling and ranked without asserting an achieved speedup', () => {
  const c = coverage(snap([{ ...quality, value: 0.1 }]), []);
  const item = c.top5.find(t => t.kind === 'headroom');
  const complete = categoryIds.map(id => Object.assign({}, quality, { id, category: id, value: id === 'review-catch-rate' ? 0.1 : 100 }));
  const ranked = coverage(snap(complete), []).top5;
  assert.equal(item, undefined);
  assert.match(ranked.find(t => t.kind === 'headroom')?.message ?? '', /1000.00x upper bound/);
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
  const ids = ['crater-consumers', 'dual-lock-invariance', 'w7-clean'];
  assert.deepEqual(subset(live, ...ids).map(r => r.value), [100, 100, 100]);
  const root = fixture(t);
  put(root, 'packages/kit/crater.ts', 'export const runCrater = () => ({ ok: false, checks: [] });');
  assert.deepEqual(subset(root, ...ids).map(r => r.status), ['FAILED', 'FAILED', 'FAILED']);
});
