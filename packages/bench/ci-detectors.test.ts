// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { actionsTiming, groups, type Job } from './actions-timing.ts';
import { contention } from './actions-timing/contention.ts';
import { fetchActions, record, rows } from './actions-timing/snapshot.ts';
import { ciAudit, detectWaits } from './ci-detectors.ts';
import { speedAuditMain } from './speed-audit.ts';
import { cachedCommand, parseEvents, proofFindings } from './proof-events.ts';

const dir = join(import.meta.dirname, 'fixtures/ci-timing');
const actions = join(dir, 'actions.json'), proof = join(dir, 'proof.jsonl');
const data = record(parseJson(readFileSync(actions, 'utf8')));
const events = parseEvents(readFileSync(proof, 'utf8'));
const timing = actionsTiming(data, 30), jobs = timing.runs.flatMap((r) => r.jobs);
const busy = contention(jobs, 1);
const sample = (i: number): Job => {
  const j = jobs[i];
  assert.ok(j);
  return j;
};

test('offline receipt keeps parallel elapsed time separate and sanitizes every kind of evidence', () => {
  const r = ciAudit(dir, { 'actions-json': actions, 'proof-events': proof }, true);
  assert.equal(r.schema, 'siso.ci-audit/1');
  assert.equal(r.repository, 'example/demo');
  assert.equal(r.revision, 'a'.repeat(40));
  assert.deepEqual(r.window, { from: '2026-01-01T00:00:10.000Z', as_of: '2026-01-01T00:11:40.000Z' });
  assert.equal(r.complete, false);
  assert.equal(r.proof_events, 10);
  assert.equal(r.suite?.defaultTestFiles, 0);
  assert.equal(r.runner_slots, 1);
  assert.deepEqual(r.units, { timestamps: 'unix_ms', durations: 'seconds' });
  assert.deepEqual(r.findings.map((f) => [f.id, f.confidence, f.savings_seconds.lower, f.savings_seconds.upper]), [
    ['ACTIONS_WAIT_COMPUTE', 'confirmed', 0, 170], ['SINGLE_BOX_CONTENTION', 'confirmed', 0, 170],
    ['MISSING_TEST_CAS', 'confirmed', 0, 1.5], ['DUPLICATE_STATIC_SCAN', 'confirmed', 0, 3],
    ['NODE22_STRIP_CACHE_MISSING', 'confirmed', 0, null],
  ]);
  assert.deepEqual(r.findings.map((f) => f.evidence), [busy.evidence, busy.evidence, [[1], [2]], [[5], [6]], [[8], [9]]]);
  assert.doesNotMatch(JSON.stringify(r), /tsconfig|build|large|runner_hosts|env_digest|command|lib\.ts/);
  const parallel = r.runs.find((run) => run.id === 102);
  assert.equal(parallel?.workflow_span, 70);
  assert.equal(parallel?.assigned_runner_seconds, 140);
  assert.equal(r.runs.find((run) => run.id === 200)?.first_start_lag, 130);
  assert.equal(r.runs.length, 8);
  assert.deepEqual(r.groups.at(-1), {
    workflow: 4, event: 'pull_request', job: '44575cf5b28512d7', os: 'linux', runner_class: 'self-hosted', n: 3, total: 3,
    job_creation_lag: { n: 3, p50: 90, p95: 90 }, job_wait: { n: 3, p50: 60, p95: 70 },
    job_compute: { n: 3, p50: 10, p95: 10 }, wait_seconds: 170, over_60: 1, evidence: [[202, 1, 12], [201, 1, 11], [200, 1, 10]],
  });
});

test('attempt identity, censored cancellations and cutoff truncation', () => {
  const r = actionsTiming(data, 1);
  assert.deepEqual(r.runs.map((run) => [run.attempt, run.first_start_lag, run.complete]), [[2, 13, true], [1, null, false]]);
  assert.deepEqual(sample(0).key, [300, 2, 21]);
  assert.equal(sample(0).job_compute, 2);
  assert.deepEqual(sample(1).key, [300, 1, 21]);
  assert.equal(sample(1).started_at, null);
  assert.equal(sample(2).started_at, Date.parse('2026-01-01T00:10:02Z'));
  for (const j of [sample(1), sample(2)]) {
    assert.equal(j.job_wait, null);
    assert.equal(j.job_compute, 0);
    assert.equal(j.runner, null);
    assert.deepEqual(j.censored, { from: j.created_at, to: j.completed_at });
  }
  const early = actionsTiming(data, 30, '2026-01-01T00:02:20Z');
  assert.equal(early.runs.length, 2);
  const pr = early.runs.at(-1);
  assert.equal(pr?.workflow_span, null);
  assert.equal(pr?.jobs[0]?.job_compute, null);
  assert.equal(pr?.jobs[0]?.job_wait, 40);
  assert.equal(pr?.jobs[0]?.censored?.to, Date.parse('2026-01-01T00:02:20Z'));
  assert.equal(early.runs[0]?.workflow_span, 40);
  assert.equal(early.runs[0]?.complete, true);
  assert.equal(groups(pr?.jobs ?? [])[0]?.job_wait.p95, null);
});

test('three paired samples, strict median vs inclusive p95, 80 percent coverage and alias collapse', () => {
  assert.deepEqual(busy, { capacity: 1, covered: 170, waiting: 170, over_30: 3,
    split: { push: 170, same_pr_superseded: 0, other_pr: 0, unrelated_workflow: 0 }, evidence: [[202, 1, 12], [201, 1, 11], [200, 1, 10]] });
  assert.equal(contention(jobs, 2).covered, 0);
  const independent = actionsTiming({ ...data, runner_hosts: {} }, 30);
  assert.equal(contention(independent.runs.flatMap((r) => r.jobs), 2).covered, 170);
  assert.equal(ciAudit(dir, { 'actions-json': actions, 'runner-slots': '2' }, false).findings.length, 1);
  const hit = (...waits: number[]) => detectWaits(groups(waits.map((w) => ({ ...sample(0), job_wait: w, job_compute: 40 }))),
    { ...busy, covered: 135 }).length;
  assert.equal(hit(61, 65), 0);
  assert.equal(hit(10, 40, 59), 0);
  assert.equal(hit(10, 40, 60), 1);
  assert.equal(hit(10, 41, 42), 1);
  assert.equal(detectWaits([], { ...busy, covered: 136 }).length, 1);
  assert.equal(detectWaits([], { ...busy, over_30: 2 }).length, 0);
  assert.equal(detectWaits([], { ...busy, capacity: null }).length, 0);
  assert.equal(contention(jobs.map((j) => ({ ...j, host: null })), 1).capacity, null);
  assert.equal(contention([{ ...sample(0), job_wait: 30 }], 1).over_30, 0);
});

test('half-open overlap clips both ends, excludes zero length and partitions causes', () => {
  const waiter = { ...sample(0), created_at: 1000, started_at: 51000, completed_at: 60000, job_wait: 50 };
  const segment = (a: number, b: number) => ({ ...waiter, job_wait: 0, created_at: 0, started_at: a, completed_at: b });
  const spans = [waiter, segment(0, 11000), { ...segment(11000, 21000), pr: 51 },
    { ...segment(21000, 41000), event: 'schedule' }, { ...segment(41000, 55000), event: 'push' }, segment(11000, 11000)];
  assert.deepEqual(contention(spans, 1).split, { push: 10, other_pr: 10, unrelated_workflow: 20, same_pr_superseded: 10 });
  assert.equal(contention(spans, 2).covered, 0);
  assert.equal(contention([waiter, { ...segment(0, 51000), cancelled: false }], 1).split.unrelated_workflow, 50);
});

const change = (i: number, extra = {}) => ({ ...events[i], ...extra });
const matches = (i: number, extra = {}) => proofFindings([change(i), change(i, extra)]).length;

test('test CAS requires comparable successful uncached work, recoverable misses count, mandatory repeats never count', () => {
  assert.equal(matches(0), 1);
  assert.equal(matches(0, { cache: 'recoverable_miss' }), 1);
  assert.equal(matches(0, { cache: 'disabled' }), 1);
  for (const reason of ['changed_input', 'hit', 'unknown', 'cold']) assert.equal(matches(0, { cache: reason }), 0);
  for (const patch of [{ success: false }, { fresh: true }, { flaky: true }, { complete: false }, { env_digest: 'c'.repeat(64) },
    { input_digest: 'c'.repeat(64) }, { input_digest: 'partial' }, { env_digest: '' }, { argv: ['--test', 'other'] },
    { proof_id: 'per-command' }, { manifest_verified: true }]) assert.equal(matches(0, patch), 0);
  for (const purpose of ['certification', 'mutation-baseline', 'flaky', 'fresh']) {
    const e = change(0, { purpose });
    assert.deepEqual(proofFindings([e, e]), []);
  }
  assert.equal(cachedCommand('node --test --test-cas', true, false), true);
  assert.equal(cachedCommand('node --test --test-cas', false, false), false);
  assert.equal(cachedCommand('node bin/siso-test.ts', false, false), true);
  assert.equal(cachedCommand('siso-test --mode=cold', false, false), false);
  assert.equal(cachedCommand('ci-run --cache-dir .out', false, false), false);
  assert.equal(cachedCommand('ci-run --cache-dir .out', false, true), true);
  assert.equal(matches(0, { duration_ms: undefined }), 1);
  assert.equal(proofFindings([change(0), change(0, { duration_ms: undefined })])[0]?.savings_seconds.upper, null);
});

test('PR_ELSEWHERE: project, ordered argv, semantic inputs, proof scope and intervening writes prevent deduplication', () => {
  assert.equal(matches(4), 1);
  for (const key of ['binary', 'version', 'scope', 'rules', 'purpose', 'config', 'cwd', 'output', 'env_digest']) {
    assert.equal(matches(4, { [key]: 'c'.repeat(64) }), 0);
    assert.equal(matches(4, { [key]: '' }), 0);
  }
  for (const patch of [{ argv: ['tsconfig.json', '-p'] }, { argv: ['--type-aware'] }, { argv: ['-p', 'tsconfig.web.json'] },
    { paths: ['test'] }, { paths: null }, { independent: true }, { success: false }]) assert.equal(matches(4, patch), 0);
  assert.deepEqual(proofFindings([change(4), { kind: 'write' }, change(4)]), []);
});

test('only separate fresh Node 22 workers stripping the same TS source count', () => {
  assert.equal(matches(7), 0);
  assert.equal(matches(7, { pid: 2 }), 1);
  assert.equal(matches(7, { pid: 2, compile_cache: true, shared: true, writable: false }), 1);
  for (const patch of [{ node_major: 24 }, { strip: false }, { transpiled: true }, { fresh: false }, { sources: ['src/b.ts'] },
    { env_reset: false }, { preload: true }, { compile_cache: true, shared: true, writable: true },
    { env_reset: false, inherited_preload: false, inherited_cache: true, shared: true, writable: true }]) {
    assert.equal(matches(7, { pid: 2, ...patch }), 0);
  }
  assert.deepEqual(proofFindings([change(7, { sources: ['a.js'] }), change(8, { sources: ['a.js'] })]), []);
  assert.equal(parseEvents(JSON.stringify(events)).length, 10);
  assert.deepEqual(parseEvents(''), []);
  for (const patch of [{ kind: 'invalid' }, { argv: [2] }, { success: 1 }, { binary: 2 }, { duration_ms: -1 }, { kind: 'worker' }]) {
    assert.throws(() => parseEvents(JSON.stringify([change(0, patch)])), /invalid CI evidence/);
  }
});

test('REST pagination reads all jobs of each attempt, respects the run limit and replays offline', () => {
  const calls: string[] = [], snapshot = rows(data['runs']);
  const read = (url: string) => {
    calls.push(url);
    if (url.includes('attempts/1/jobs')) return { total_count: 2, jobs: [rows(snapshot[6]?.['jobs'])[url.endsWith('=1') ? 0 : 1]] };
    if (url.includes('attempts/2/jobs')) return { total_count: 1, jobs: snapshot[7]?.['jobs'] };
    return { total_count: 2, workflow_runs: [{ ...snapshot[7], head_sha: data['revision'] }] };
  };
  const online = fetchActions('example/demo', '2026-01-01T00:11:40Z', 1, read);
  const replay = actionsTiming(online, 1);
  assert.equal(replay.runs.length, 2);
  assert.equal(replay.runs[1]?.jobs.length, 2);
  assert.equal(replay.runs[1]?.revision, data['revision']);
  assert.deepEqual(calls, [
    'repos/example/demo/actions/runs?created=%3C%3D2026-01-01T00%3A11%3A40Z&per_page=100&page=1',
    'repos/example/demo/actions/runs/300/attempts/1/jobs?per_page=100&page=1',
    'repos/example/demo/actions/runs/300/attempts/1/jobs?per_page=100&page=2',
    'repos/example/demo/actions/runs/300/attempts/2/jobs?per_page=100&page=1',
  ]);
  const empty = fetchActions('a/b', '2026-01-01T00:11:40Z', 2, (url) =>
    url.endsWith('/commits/HEAD') ? { sha: data['revision'] } : { total_count: 0, workflow_runs: [] });
  assert.deepEqual(actionsTiming(empty, 2).runs, []);
  assert.throws(() => fetchActions('a/b', 'now', 1, () => ({ total_count: 1, workflow_runs: [] })), /pagination/);
});

test('malformed snapshots, cross-attempt jobs and invalid cutoffs fail closed', () => {
  const first = rows(data['runs'])[0], job = rows(first?.['jobs'])[0];
  const bad = (patch: Record<string, unknown>) => assert.throws(() => actionsTiming({ ...data, ...patch }, 30), /invalid CI evidence/);
  for (const patch of [{ repository: 'path/../bad' }, { revision: 'main' }, { as_of: '2026-02-30T10:00:00Z' },
    { runs: {} }, { runs: [first, first] }, { runs: [{ ...first, jobs: [job, job] }] }, { runs: [false] }]) bad(patch);
  for (const patch of [{ id: 0 }, { name: '' }, { run_id: 0 }, { run_attempt: 2 }, { completed_at: '2026-01-01T00:00:00Z' }]) {
    bad({ runs: [{ ...first, jobs: [{ ...job, ...patch }] }] });
  }
  assert.throws(() => actionsTiming(data, 1, '2026-01-02T00:00:00Z'), /cutoff/);
});

test('invalid audit options never fall through to the default probe or print raw evidence', (t) => {
  const err: string[] = [];
  t.mock.method(process.stderr, 'write', (s: string) => { err.push(s); return true; });
  const file = ['--actions-json', actions];
  for (const args of [['--actions-limit', '0'], ['--runner-slots', '1.5'], ['--actions-repo', 'a/b'], ['--as-of', 'now'],
    ['--cmd', 'a=unused'], ['--probe'], ['--measure-tests', 'unused'], ['--ci-log', 'unused'], ['--budget', 'unused'],
    ['--compare', 'unused'], ['--fail-on-regression'], ['--fail-over-ms', '0']]) assert.equal(speedAuditMain([...file, ...args]), 2);
  assert.equal(speedAuditMain(['--actions-limit', '10']), 2);
  assert.equal(speedAuditMain(['--actions-json', proof]), 2);
  assert.equal(speedAuditMain(['--actions-repo', '../bad']), 2);
  assert.match(err.join(''), /expected positive integer/);
  assert.match(err.join(''), /cannot be combined/);
  assert.doesNotMatch(err.join(''), /input_digest|tsconfig/);
  const proofOnly = ciAudit(dir, { 'proof-events': proof }, false);
  assert.equal(proofOnly.findings.length, 3);
  assert.equal(proofOnly.complete, false);
  const atStart = ciAudit(dir, { 'actions-json': actions, 'as-of': '2026-01-01T00:01:40Z' }, false);
  assert.equal(atStart.runs.length, 2);
  assert.equal(atStart.runs[0]?.jobs.length, 2);
  assert.equal(atStart.window.as_of, '2026-01-01T00:01:40.000Z');
});

test('skipped placeholders with a backdated end cannot move first start or enter wait statistics', () => {
  const first = rows(data['runs'])[0], job = rows(first?.['jobs'])[0];
  const skipped = { ...job, id: 44, conclusion: 'skipped', completed_at: '2026-01-01T00:00:00Z' };
  const run = { ...first, jobs: [skipped, job] };
  const receipt = actionsTiming({ ...data, runs: [run] }, 30);
  assert.equal(receipt.runs[0]?.jobs.length, 1);
  assert.equal(receipt.runs[0]?.complete, true);
});

test('queue coverage cannot cross operating system or runner class boundaries', () => {
  const otherPool = (patch: Record<string, unknown>) => jobs.map((j) => j.event === 'push' ? { ...j, ...patch } : j);
  assert.equal(contention(otherPool({ os: 'windows' }), 1).covered, 0);
  assert.equal(contention(otherPool({ runner_class: 'hosted' }), 1).covered, 0);
});

test('a nullable queue timestamp cannot invent a wait, even when the job finished', () => {
  const first = rows(data['runs'])[0], job = rows(first?.['jobs'])[0];
  const run = { ...first, jobs: [{ ...job, labels: ['windows-latest'], created_at: null, runner_id: null }] };
  const report = actionsTiming({ ...data, runs: [run] }, 1);
  const j = report.runs[0]?.jobs[0];
  assert.equal(j?.job_creation_lag, null);
  assert.equal(j?.job_wait, null);
  assert.equal(j?.job_compute, 40);
  assert.equal(j?.os, 'windows');
  assert.equal(j?.runner_class, 'hosted');
  assert.equal(report.complete, false);
  assert.equal(report.runs[0]?.assigned_runner_seconds, 0);
});
