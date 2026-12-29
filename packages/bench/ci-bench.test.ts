// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { fetchActionsAsync, record, rows } from './actions-timing/snapshot.ts';
import { ciBenchHtml, compareCiBench } from './ci-bench/report.ts';
import { cutPlan } from './ci-bench/cuts.ts';
import { OSS_BASELINES } from './ci-bench/oss-baselines.ts';
import { compareToOss } from './ci-bench/vs-oss.ts';
import { detect, nodePrefixes, scratchBase } from './ci-bench/probes.ts';
import { ciBench } from './ci-bench.ts';
import { diagnoseText } from './speed-audit.ts';

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'bench-case-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.github/workflows'), { recursive: true });
  return repo;
}
const cli = (...args: string[]) =>
  spawnSync(process.execPath, [join(import.meta.dirname, '../../bin/siso.ts'), 'ci-bench', ...args], { encoding: 'utf8' });
const workflow = (repo: string, text: string) => writeFileSync(join(repo, '.github/workflows/check.yml'), text);
const actionsJson = join(import.meta.dirname, 'fixtures/ci-timing/actions.json');

test('EC1 diagnoses all workflow risks and clears them on repair', async (t) => {
  const repo = fixture(t);
  mkdirSync(join(repo, 'crates'));
  workflow(
    repo,
    `on: pull_request
max-parallel: 2
timeout-minutes: 30
fetch-depth: 0
run: |
  apt-get install tool
  npm test && npm test
  cargo test`,
  );
  const { ec1 } = await ciBench(repo);
  assert.equal(ec1.workflows.filter((f) => f.id.startsWith('GHA_')).length, 9);
  workflow(repo, 'on: pull_request\ncancel-in-progress: true\nuses: actions/cache@v4\npath: target/release\nrun: cargo nextest run');
  assert.equal((await ciBench(repo)).ec1.smellCount, 0);
  const ids = new Set(
    diagnoseText('node --test unit.test.ts\nimport "node:test"\nfor (const x of scenarios) { await run(x) }', 500).map((f) => f.id),
  );
  assert.ok(ids.has('TYPES_STRIPPED_EVERY_PROCESS'));
  assert.ok(ids.has('PROMISES_TRACKED_BY_TEST_RUNNER'));
});

test('EC2 measures attempts, wait, compute and runner occupancy independently', async (t) => {
  const repo = fixture(t);
  const { ec2 } = await ciBench(repo, { actionsJson });
  assert.ok('runCount' in ec2);
  assert.deepEqual(
    [ec2.runCount, ec2.attempts, ec2.queueWaitP50Sec, ec2.queueWaitP95Sec, ec2.computeP50Sec, ec2.computeP95Sec],
    [7, 8, 0, 70, 10, 70],
  );
  assert.deepEqual([ec2.firstPassGreenPct, ec2.rerunWastePct, ec2.contention.covered], [85.71, 0.54, 170]);
  assert.ok(ec2.findings.some((f) => f.id === 'SINGLE_BOX_CONTENTION'));
  assert.equal((await ciBench(repo, { withActions: true })).ec2.status, 'unavailable');
});

test('EC3 and EC4 retain private caches, isolate writes and expose intermittent failures', async (t) => {
  const repo = fixture(t);
  const command = `if touch "${repo}/leak"; then exit 9; fi
touch local
if [ ! -f "$TMPDIR/cache" ]; then
  node -e 'for(let i=0;i<80000000;i++) Math.sqrt(i)'
  touch "$TMPDIR/cache"
fi
if [ ! -f warm ]; then touch warm; exit 0; fi
if [ ! -f ready ]; then touch ready; exit 0; fi
if [ ! -f sample2 ]; then touch sample2; exit 0; fi
if [ ! -f sample3 ]; then touch sample3; exit 0; fi
if [ -f toggle ]; then rm toggle; exit 1; fi
touch toggle
node -e 'for(let i=0;i<50000000;i++) Math.sqrt(i)'`;
  const { ec3, ec4, spans } = await ciBench(repo, { mode: 'full', commands: [{ name: 'sample', command }] });
  const probe = ec3.probes[0];
  assert.ok(probe && probe.cacheReuseRatio > 1 && probe.peakRssMiB !== null && probe.peakRssMiB > 0);
  assert.ok(ec4.flakeRatePct && ec4.flakeRatePct > 0);
  assert.equal(ec4.noisy, true);
  assert.equal(probe.exitCode, 0);
  assert.equal(ec4.failCount, 2);
  assert.equal(spans.length, 14);
  assert.ok(!existsSync(join(repo, 'local')) && !existsSync(join(repo, 'leak')));
});

test('EC5 and EC6 protect regression tests even when static hints fire', async (t) => {
  const repo = fixture(t);
  writeFileSync(join(repo, 'a.test.js'), 'test.skip("missing",()=>{})');
  writeFileSync(join(repo, 'test_case.py'), 'assert True');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '-qm', 'fix: cover regression');
  const { ec5, ec6 } = await ciBench(repo);
  assert.equal(ec5.commitsSampled, 1);
  assert.deepEqual(ec6.zeroAssertions, ['a.test.js']);
  assert.equal(ec6.focusedOrSkipped, 1);
  assert.equal(ec6.tautologies, 1);
  assert.deepEqual(ec6.protectedGoodTests.toSorted(), ['a.test.js', 'test_case.py']);
  assert.equal(ec6.deletionPolicy, 'require-mutation-or-fault-parity');
});

test('compare and ratchet name regressions and accept tighter results', async (t) => {
  const repo = fixture(t),
    file = join(repo, 'baseline.json');
  const args = ['--repo', repo, '--actions-json', actionsJson];
  const compare = () => cli(...args, '--compare', file, '--fail-on-regression');
  assert.equal(cli(...args, '--save', file).status, 0);
  workflow(repo, 'fetch-depth: 0');
  const red = compare();
  assert.equal(red.status, 1);
  assert.match(red.stderr, /smellCount/);
  assert.equal(cli(...args, '--save', file).status, 0);
  workflow(repo, 'fetch-depth: 1');
  assert.equal(compare().status, 0);
  const baseline = await ciBench(repo, { actionsJson });
  baseline.thresholds.computeP50Sec = 1;
  writeFileSync(file, JSON.stringify(baseline));
  const ratchet = cli(...args, '--ratchet-from', file);
  assert.equal(ratchet.status, 0, ratchet.stderr); // 9 seconds is inside the Actions noise floor.
});

test('fleet emits ranked JSON, standalone HTML and seven spans per repo', (t) => {
  const a = fixture(t),
    b = fixture(t),
    html = join(a, 'out.html'),
    spans = join(a, 'out.jsonl');
  workflow(b, 'fetch-depth: 0');
  const result = cli('--repos', [a, b].join(','), '--json', '--html', html, '--otel-out', spans);
  assert.equal(result.status, 0, result.stderr);
  const fleet = record(parseJson(result.stdout));
  assert.equal(fleet['schema'], 'siso.ci-bench-fleet/1');
  assert.equal(rows(fleet['reports']).length, 2);
  assert.match(readFileSync(html, 'utf8'), /EC7/);
  const lines = readFileSync(spans, 'utf8').trim().split('\n');
  assert.equal(lines.length, 14);
  for (const line of lines) assert.match(String(record(parseJson(line))['name']), /^cicd\.pipeline\.ec[1-7]$/);
});

test('EC1 recognizes cancellation scoped to PR events', async (t) => {
  const repo = fixture(t);
  for (const value of ["${{ github.event_name == 'pull_request' }}", 'false']) {
    workflow(repo, 'on: pull_request\nconcurrency:\n  cancel-in-progress: ' + value);
    const { ec1 } = await ciBench(repo);
    assert.equal(ec1.workflows.some((f) => f.id === 'GHA_MISSING_CANCEL_IN_PROGRESS'), !value.startsWith('$'));
  }
});

test('EC1 asks for cancellation where a pull request starts the workflow, not where its name is only read', async (t) => {
  const repo = fixture(t);
  const asked = async (text: string) => {
    workflow(repo, text);
    return (await ciBench(repo)).ec1.workflows.some((f) => /CANCEL_IN_PROGRESS|CONCURRENCY_BLOCK/.test(f.id));
  };
  const job = "jobs:\n  a:\n    if: github.event_name != 'pull_request'\n    runs-on: ubuntu-24.04\n";
  assert.equal(await asked('on:\n  workflow_call:\n' + job), false);
  assert.equal(await asked('on:\n  pull_request:\n' + job), true);
  assert.equal(await asked('on: [push, pull_request]\n' + job), true);
});

test('EC3 measures CPU and resident memory inside Bubblewrap', async (t) => {
  const command = `node -e 'const b = Buffer.alloc(16 * 1024 * 1024, 1);
    for (let i = 0; i < 30000000; i++) b[i % b.length] ^= i;
    console.log(b[1])'`;
  const { ec3 } = await ciBench(fixture(t), { mode: 'full', runs: 1, commands: [{ name: 'usage', command }] });
  const probe = ec3.probes[0];
  assert.ok(probe && probe.exitCode === 0);
  assert.ok(probe.coldCpuMs && probe.coldCpuMs > 0);
  assert.ok(probe.warmCpuMs && probe.warmCpuMs > 0);
  assert.ok(probe.peakRssMiB !== null && probe.peakRssMiB >= 12);
});

test('EC2 bounds in-flight requests and retains attempt order after a partial failure', async () => {
  const latest = [9, 4, 8].map((id) => ({ id, run_attempt: id === 9 ? 2 : 1, head_sha: 'a'.repeat(40) }));
  let active = 0, peak = 0;
  const finished: number[] = [];
  const read = async (path: string) => {
    if (path.includes('created=')) return { total_count: latest.length, workflow_runs: latest };
    const index = Number(path.split('/')[5]);
    peak = Math.max(peak, ++active);
    if (path.includes('/9/attempts/1/')) await setImmediate();
    active--;
    finished.push(index);
    if (index === 4) throw new Error('HTTP 404 /private/detail');
    return { total_count: 1, jobs: [{ id: index }] };
  };
  const result = await fetchActionsAsync('example/project', '2026-01-01T00:00:00Z', 3, { read, concurrency: 2 });
  assert.equal(peak, 2);
  assert.deepEqual(finished, [9, 4, 8, 9]);
  assert.deepEqual(result.runs.map((r) => [r.id, r.run_attempt, r.jobs[0]?.['id']]), [[9, 1, 9], [9, 2, 9], [4, 1, undefined], [8, 1, 8]]);
  assert.deepEqual(result.failures, ['GitHub 404. Check repository and access']);
});

test('CLI limits Actions to 15 fleet or 30 single runs unless overridden', (t) => {
  const repo = fixture(t);
  const workflow_runs = Array.from({ length: 31 }, (_, i) => ({
    id: i + 1, run_attempt: 1, created_at: '2025-01-01T00:00:00Z', head_sha: 'a'.repeat(40),
  }));
  const listing = JSON.stringify({ total_count: workflow_runs.length, workflow_runs });
  writeFileSync(join(repo, 'gh'), `#!/bin/sh
case "$4" in
  *created=*) echo '${listing}' ;;
  *) echo '{"total_count":0,"jobs":[]}' ;;
esac
`, { mode: 0o755 });
  for (const fleet of [true, false]) {
    for (const limit of [undefined, 2]) {
      const flags = [fleet ? '--repos' : '--repo', repo, fleet ? '--actions-repos' : '--actions-repo', 'example/project', '--json'];
      if (limit) flags.push('--actions-limit', String(limit));
      const result = spawnSync(process.execPath, [join(import.meta.dirname, '../../bin/siso.ts'), 'ci-bench', ...flags], {
        encoding: 'utf8', env: { ...process.env, PATH: repo + ':' + process.env['PATH'] },
      });
      assert.equal(result.status, 0, result.stderr);
      const output = record(parseJson(result.stdout));
      const report = fleet ? rows(output['reports'])[0] : output;
      assert.equal(record(report?.['ec2'])['runCount'], limit ?? (fleet ? 15 : 30));
    }
  }
});

test('EC2 clamps a two-second inversion, omits queued jobs and degrades on excessive skew', async t => {
  const repo = fixture(t);
  const file = join(repo, 'snapshot.json');
  const snapshot = record(parseJson(readFileSync(actionsJson, 'utf8')));
  const run = rows(snapshot['runs'])[0];
  assert.ok(run);
  const job = rows(run['jobs'])[0];
  assert.ok(job);
  const sample = async (started_at: string) => {
    const jobs = [
      { ...job, created_at: '2026-01-01T00:01:42Z', started_at, completed_at: '2026-01-01T00:01:39Z' },
      { ...job, id: 2, started_at: null, completed_at: null, status: 'queued' },
    ];
    writeFileSync(file, JSON.stringify({ ...snapshot, runs: [{ ...run, jobs }] }));
    return (await ciBench(repo, { actionsJson: file })).ec2;
  };
  const measured = await sample('2026-01-01T00:01:40Z');
  assert.ok('topJobs' in measured);
  assert.deepEqual([measured.queueWaitP50Sec, measured.computeP50Sec, measured.topJobs[0]?.n, measured.complete], [0, 0, 1, false]);
  assert.equal((await sample('2026-01-01T00:01:30Z')).status, 'unavailable');
});

test('eval export appends one row per comparison and preserves missing measurements', async t => {
  const repo = fixture(t);
  const baseline = join(repo, 'before.json');
  const output = join(repo, 'pairs.jsonl');
  const prev = await ciBench(repo, { actionsJson });
  assert.ok('totalWallP50Sec' in prev.ec2 && prev.ec2.totalWallP50Sec);
  prev.ec2.totalWallP50Sec *= 2;
  prev.thresholds.smellCount += 3;
  prev.thresholds.computeP50Sec = 15;
  writeFileSync(baseline, JSON.stringify(prev));
  for (let i = 0; i < 2; i++) {
    const result = cli('--repo', repo, '--actions-json', actionsJson, '--compare', baseline, '--export-eval', output);
    assert.equal(result.status, 0, result.stderr);
  }
  const lines = readFileSync(output, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const row = record(parseJson(line));
    assert.equal(row['schema'], 'siso.swe-ci-perf/1');
    assert.deepEqual(row['deltas'], { smellCount: -3, computeP50Sec: -5, queueWaitP50Sec: 0, coldP50Ms: null, warmP50Ms: null,
      flakeRatePct: null, powerScore: 0 });
    assert.deepEqual([row['smellsEliminated'], row['wallSpeedupPct'], row['flakeDelta'], row['parityRequired']], [3, 50, null, true]);
  }
});

test('consumer ratchet prefers .github, falls back to .siso and blocks a planted workflow regression', t => {
  const repo = fixture(t);
  const root = join(import.meta.dirname, '../..');
  const yaml = readFileSync(join(root, '.github/workflows/ci-fast.yml'), 'utf8');
  const script = /Run the consumer contract[\s\S]*?run: \|\n([\s\S]*?)\n      - name: Save manifests/.exec(yaml)?.[1];
  assert.ok(script);
  const run = () => spawnSync('sh', ['-e', '-c', script.replace('../bedrock', '"$1"'), 'step', root], { cwd: repo });
  const baseline = join(repo, '.github/ci-bench.baseline.json');
  assert.equal(run().status, 0);
  assert.equal(cli('--repo', repo, '--write-baseline').status, 0);
  assert.ok(existsSync(baseline) && !existsSync(join(repo, '.siso')));
  assert.equal(run().status, 0);
  workflow(repo, 'fetch-depth: 0');
  assert.equal(run().status, 1);
  mkdirSync(join(repo, '.siso'));
  copyFileSync(baseline, join(repo, '.siso/ci-bench.baseline.json'));
  assert.equal(cli('--repo', repo, '--write-baseline').status, 0);
  assert.equal(run().status, 0, 'the new baseline takes precedence');
  rmSync(baseline);
  assert.equal(run().status, 1, 'the legacy baseline still catches the regression');
});

test('CLI fault budget limits deterministic mutations and passes a single path to the runner', t => {
  const repo = fixture(t);
  writeFileSync(join(repo, 'flag.ts'), 'export const flag = (x: number) => x>0 === true');
  writeFileSync(join(repo, 'flag.test.ts'), "import { flag } from './flag.ts'; if (!flag(1)) throw new Error()");
  const result = cli('--repo', repo, '--audit-test-value', '--faults', '2', '--test-cmd', 'node --test', '--json');
  assert.equal(result.status, 0, result.stderr);
  const audit = record(record(parseJson(result.stdout))['testValue']);
  assert.deepEqual([audit['injected'], audit['killed']], [2, 2]);
});

test('EC2 retains rerun job compute and distinguishes invalid evidence from transport errors', async t => {
  const repo = fixture(t);
  const file = join(repo, 'rerun.json');
  const snapshot = record(parseJson(readFileSync(actionsJson, 'utf8')));
  const run = rows(snapshot['runs'])[0];
  assert.ok(run);
  const job = rows(run['jobs'])[0];
  assert.ok(job);
  const sample = async (completed_at: string) => {
    const jobs = [{ ...job, name: 'Check <unit> ⭐', created_at: '2026-01-01T00:45:40Z', completed_at }];
    writeFileSync(file, JSON.stringify({ ...snapshot, runs: [{ ...run, run_attempt: 2, jobs }] }));
    return (await ciBench(repo, { actionsJson: file })).ec2;
  };
  const result = await sample('2026-01-01T00:01:50Z');
  assert.ok('topJobs' in result);
  assert.deepEqual([result.topJobs[0]?.name, result.computeP50Sec, result.queueWaitP50Sec], ['Check unit', 10, 0]);
  const invalid = await sample('2026-01-01T00:01:15Z');
  assert.ok('reason' in invalid);
  assert.match(invalid.reason, /invalid CI evidence: timestamps out of order/);
});

test('EC3 masks the host home, omits escaping links and mounts dependencies read-only', t => {
  const repo = fixture(t), home = fixture(t);
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh', 'marker'), 'synthetic');
  symlinkSync('/etc/passwd', join(repo, 'outside'));
  symlinkSync(join(home, '.ssh'), join(repo, 'private'));
  mkdirSync(join(repo, 'node_modules'));
  writeFileSync(join(repo, 'node_modules', 'marker'), 'available');
  const command = `test ! -L outside && test ! -L private && ! cat "${home}/.ssh/marker" &&
    ! cat "$HOME/.ssh/marker" && cat node_modules/marker && ! touch node_modules/changed`;
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '../../bin/siso-ci-bench.ts'),
    '--repo', repo, '--mode', 'full', '--runs', '1', '--cmd', 'security=' + command.replaceAll('\n', ' '), '--json'],
    { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const report = record(parseJson(result.stdout));
  const probe = rows(record(report['ec3'])['probes'])[0];
  assert.equal(probe?.['exitCode'], 0);
  assert.equal(record(report['ec4'])['passCount'], 1);
  assert.ok(!existsSync(join(repo, 'node_modules/changed')));
});

test('full comparisons ignore timing noise and reject a planted slowdown', t => {
  const repo = fixture(t), file = join(repo, 'base.json');
  const args = ['--repo', repo, '--mode', 'full', '--runs', '1', '--cmd'];
  const compare = (cost: number) => cli(...args, 'check=sleep ' + cost, '--compare', file, '--fail-on-regression');
  assert.equal(cli(...args, 'check=sleep 0.25', '--save', file).status, 0);
  const stable = compare(0.25);
  assert.equal(stable.status, 0, stable.stderr);
  const slow = compare(0.45);
  assert.equal(slow.status, 1);
  assert.match(slow.stderr, /coldP50Ms|warmP50Ms/);
});

test('time limits require both relative and absolute increases while flake rate stays strict', async t => {
  const repo = fixture(t), file = join(repo, 'base.json');
  const report = await ciBench(repo);
  Object.assign(report.thresholds, { warmP50Ms: 100, coldP50Ms: 500, computeP50Sec: 100, queueWaitP50Sec: 1, flakeRatePct: 0 });
  writeFileSync(file, JSON.stringify(report));
  Object.assign(report.thresholds, { warmP50Ms: 160, coldP50Ms: 625, computeP50Sec: 115, queueWaitP50Sec: 11, flakeRatePct: 0.01 });
  const bad = () => compareCiBench(report, file).filter(d => d.status === 'regressed').map(d => d.metric);
  assert.deepEqual(bad(), ['flakeRatePct']);
  Object.assign(report.thresholds, { warmP50Ms: 161, coldP50Ms: 626, computeP50Sec: 116, queueWaitP50Sec: 12 });
  assert.equal(bad().length, 5);
});

test('EC3 detects workspace checks and EC4 prefers passing tests and flags broken probes', async t => {
  const repo = fixture(t);
  for (const dir of ['app', 'fleet/rust/unit']) {
    mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, dir, 'Cargo.toml'), '');
  }
  mkdirSync(join(repo, 'vendor'));
  writeFileSync(join(repo, 'test_math.py'), 'import unittest\nclass Math(unittest.TestCase):\n    def test_sum(self): self.assertEqual(1+2, 3)');
  writeFileSync(join(repo, 'a.test.ts'), "import 'node:child_process'");
  writeFileSync(join(repo, 'b.test.ts'), 'assert(true)');
  assert.equal(detect(repo, ['a.test.ts', 'b.test.ts']).at(-1)?.command, 'node --test ./b.test.ts');
  assert.deepEqual(detect(repo, ['tool.py']).map(p => p.name), ['cargo', 'cargo']);
  assert.ok(detect(repo, ['test_math.py']).some(p => p.command.includes('unittest')));
  const run = (commands: { name: string; command: string }[]) => ciBench(repo, { mode: 'full', runs: 1, commands });
  const broken = await run([{ name: 'failed', command: 'false' }]);
  assert.ok('brokenProbe' in broken.ec4 && broken.ec4.brokenProbe);
  assert.equal(broken.ec4.flakeRatePct, null);
  const healthy = await run([{ name: 'toy', command: 'true' }, { name: 'test-bad', command: 'test "$SISO_GATES_NO_CACHE" = 1' },
    { name: 'unit', command: 'node -e "process.exit(0)"' }]);
  assert.ok('name' in healthy.ec4 && healthy.ec4.name === 'unit');
});

test('fleet disambiguates matching names and escapes HTML and SVG values', async t => {
  const root = fixture(t);
  const paths = ['one/shared', 'two/shared', 'three/shared'];
  for (const path of paths) mkdirSync(join(root, path), { recursive: true });
  const result = cli('--repos', paths.map(path => join(root, path)).join(','), '--concurrency', '2', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(rows(record(parseJson(result.stdout))['reports']).map(r => r['repo']), paths);
  const report = await ciBench(root);
  report.repo = '"\'<tag>';
  report.ec7.reachableCutPct = Infinity;
  const html = ciBenchHtml([report]);
  assert.match(html, /&quot;&#39;&lt;tag&gt;/);
  assert.doesNotMatch(html, /width="Infinity"/);
});

test('EC1 evaluates cache, fetch and native flags within each job', async t => {
  const repo = fixture(t);
  mkdirSync(join(repo, 'crates'));
  workflow(repo, [
    'on: pull_request',
    'concurrency:',
    "  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
    'jobs:',
    '  build:',
    '    steps:',
    '      - uses: actions/cache@v4',
    '      - run: docker build .',
    '  lean:',
    '    steps:',
    '      - run: apt-get install lean',
    '  verify:',
    '    steps:',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          cache: npm',
    '      - run: node bin/siso.ts check',
    ...['gitleaks git', 'git diff', 'git log'].flatMap((cmd, i) =>
      ['  release' + i + ':', '    steps:', '      - uses: actions/checkout@v4', '        with:', '          fetch-depth: 0', '      - run: ' + cmd]),
  ].join('\n'));
  const { ec1 } = await ciBench(repo);
  assert.deepEqual(ec1.workflows.map(f => f.id), ['GHA_UNCACHED_APT_OR_TOOL_INSTALL', 'GHA_UNACTIVATED_NATIVE_CRATES']);
  workflow(repo, 'fetch-depth: 0\nrun: node bin/siso-basics.ts --repo . --base "$SHA"');
  assert.ok(!(await ciBench(repo)).ec1.workflows.some(f => f.id === 'GHA_FULL_GIT_FETCH'));
  workflow(repo, 'jobs:\n  check:\n    steps:\n      - run: git status\n        fetch-depth: 0');
  assert.deepEqual((await ciBench(repo)).ec1.workflows.map(f => f.id), ['GHA_FULL_GIT_FETCH']);
});

test('EC5 ignores generated root inventory while retaining real configuration changes', async t => {
  const repo = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '-qm', 'sample');
  };
  for (const name of ['ECOSYSTEM.json', 'site-facts.json', 'REPO-MAP.md']) writeFileSync(join(repo, name), '{}');
  commit();
  assert.equal((await ciBench(repo)).ec5.rootConfigTouchPct, 0);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1');
  writeFileSync(join(repo, 'ECOSYSTEM.json'), '[]');
  commit();
  assert.equal((await ciBench(repo)).ec5.estimatedSkipCeilingPct, 50);
  writeFileSync(join(repo, 'tsconfig.json'), '{}');
  commit();
  assert.equal((await ciBench(repo)).ec5.rootConfigTouchPct, 33.33);
});

test('EC6 requires real assertion calls and catches self-comparisons', async t => {
  const repo = fixture(t);
  mkdirSync(join(repo, 'fixtures'));
  mkdirSync(join(repo, 'tests'));
  const samples = {
    'fixtures/fake.test.ts': 'assert.ok(true)',
    'mock-api.test.ts': 'assert.ok(true)',
    'tests/helper.ts': 'assert.ok(true)',
    'empty.test.ts': 'import assert from "node:assert"; // expect(true)\n/* assert.ok(true) */ "should assert(true)"',
    'test_empty.py': '# self.assertEqual(x, x)\n"should assert 1 == 1"',
    'equal.test.ts': 'assert.equal(1, 1); assert.strictEqual(x, x); assert.deepEqual(1, 1); expect(1).toBe(1)',
    'test_equal.py': 'assert x == x\nassert 1 == 1\nself.assertEqual(x, x)\nself.assertTrue(True)',
    'test_case.py': 'self.assertEqual(x, 1)',
    'test_simple.py': 'assertEqual(x, 1)',
    'ok.spec.ts': 'assert(x)',
    'expect.test.ts': 'expect(x).toBe(1)',
    'math_test.rs': '#[test] fn test_math() { assert!(x) }',
    'browser_test.rs': '// #[test]\nfn launch() {}',
    'module_test.rs': '#[cfg(test)] mod tests { fn check() { assert!(x) } }',
  };
  for (const [path, body] of Object.entries(samples)) writeFileSync(join(repo, path), body);
  const { ec6 } = await ciBench(repo);
  assert.equal(ec6.testFiles, 10);
  assert.deepEqual(ec6.zeroAssertions.toSorted(), ['empty.test.ts', 'test_empty.py']);
  assert.equal(ec6.tautologies, 8);
});

test('EC1 reports each workflow finding once and excludes reusable and unrelated native jobs', async t => {
  const repo = fixture(t);
  mkdirSync(join(repo, 'crates'));
  const jobs = 'jobs:\n  first:\n    run: node bin/siso.ts check\n  second:\n    run: node bin/siso.ts check';
  workflow(repo, 'on: pull_request\n' + jobs);
  const ids = (await ciBench(repo)).ec1.workflows.map(f => f.id);
  assert.equal(ids.length, new Set(ids).size);
  assert.ok(ids.includes('GHA_UNACTIVATED_NATIVE_CRATES') && ids.includes('GHA_MISSING_CONCURRENCY_BLOCK'));
  for (const src of ['on:\n  workflow_call:\n' + jobs, 'jobs:\n  package:\n    run: node build.js']) {
    workflow(repo, src);
    assert.ok(!(await ciBench(repo)).ec1.workflows.some(f => f.id === 'GHA_UNACTIVATED_NATIVE_CRATES'));
  }
});

test('EC3 averages the two middle probes and rejects a single warm outlier from the median', async t => {
  const commands = [
    { name: 'check', command: 'if [ "$SISO_GATES_NO_CACHE" = 0 ] && [ ! -f spike ]; then touch spike; sleep 0.4; fi' },
    { name: 'other', command: 'sleep 0.15' },
  ];
  const { ec3, thresholds } = await ciBench(fixture(t), { mode: 'full', runs: 1, commands });
  const [a, b] = ec3.probes;
  assert.ok(a && b && a.warmWallMs < b.warmWallMs);
  assert.equal(thresholds.coldP50Ms, (a.coldWallMs + b.coldWallMs) / 2);
  assert.equal(thresholds.warmP50Ms, (a.warmWallMs + b.warmWallMs) / 2);
});

test('EC3 runs Node from a hosted tool cache outside home and rejects private prefixes', t => {
  const repo = fixture(t), tools = fixture(t), home = fixture(t);
  const prefix = join(tools, 'opt/hostedtoolcache/node/24.22.3/x64');
  const executable = join(prefix, 'bin/node');
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  copyFileSync(process.execPath, executable);
  const alias = join(tools, 'alias');
  mkdirSync(join(alias, 'bin'), { recursive: true });
  symlinkSync(executable, join(alias, 'bin/node'));
  assert.deepEqual(nodePrefixes(join(alias, 'bin/node'), home), [alias, prefix]);
  for (const path of [home, join(home, '.ssh'), join(home, '.config/tool')]) {
    mkdirSync(join(path, 'bin'), { recursive: true });
    const file = join(path, 'bin/node');
    writeFileSync(file, 'fixture');
    assert.deepEqual(nodePrefixes(file, home), []);
  }
  const command = 'unit=node -e "process.exit(process.execPath === process.argv[1] ? 0 : 1)" ' + executable;
  const result = spawnSync(executable, [join(import.meta.dirname, '../../bin/siso-ci-bench.ts'),
    '--repo', repo, '--mode', 'full', '--runs', '1', '--cmd', command, '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = record(parseJson(result.stdout));
  assert.equal(rows(record(report['ec3'])['probes'])[0]?.['exitCode'], 0);
  assert.equal(record(report['ec4'])['passCount'], 1);
});

test('measure finds Bubblewrap on the host PATH and passes only the sandbox environment', t => {
  const tools = fixture(t), cwd = fixture(t), cache = fixture(t);
  const real = execFileSync('/bin/sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).trim();
  const wrapper = join(tools, 'bwrap');
  writeFileSync(wrapper, '#!/bin/sh\n: > "$0.used"\nexec "$REAL_BWRAP" "$@"\n', { mode: 0o755 });
  const script = `
    import { measure } from './ci-bench/probes.ts';
    process.exitCode = measure(process.argv[1], process.argv[2], process.argv[3], true).exit;
  `;
  const command = 'test "$TZ" = UTC && test -z "${SISO_TEST_SECRET_LEAK+x}" && test -z "${REAL_BWRAP+x}"';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, cwd, cache, command], {
    cwd: import.meta.dirname,
    env: { ...process.env, PATH: tools, REAL_BWRAP: real, TZ: 'GMT', SISO_TEST_SECRET_LEAK: '1' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(wrapper + '.used'), 'timeout must invoke the host PATH wrapper');
});

test('EC6 keeps assertions after regex quotes and resolves named node:assert calls only', async t => {
  const repo = fixture(t);
  const files = {
    'regex.test.ts': `const quote = /['"]/; assert.ok(quote.test(x))`,
    'private.test.ts': 'class Example { #test() { expect(x).toBe(1) } }',
    'named.test.mjs': "import { equal, ok } from 'node:assert/strict'; equal(x, 3)",
    'alias.test.tsx': "import { deepStrictEqual as same } from 'node:assert'; same(x, y)",
    'unused.test.js': "import { rejects } from 'node:assert'; // rejects(x)",
    'other.test.js': "import { ok } from 'not-assert'; ok(x)",
    'empty.test.ts': 'const fake = /assert.ok(x)/',
    'test_comment.py': '# assert something',
  };
  for (const [file, src] of Object.entries(files)) writeFileSync(join(repo, file), src);
  const { ec6 } = await ciBench(repo);
  assert.deepEqual(ec6.zeroAssertions.toSorted(), ['empty.test.ts', 'other.test.js', 'test_comment.py', 'unused.test.js']);
});

test('EC3 keeps same-device TMPDIR, prefers home cache across devices and falls back for a separate cache', t => {
  const repo = fixture(t), home = fixture(t), temp = fixture(t);
  const base = join(home, '.cache/siso-ci-bench/tmp');
  assert.equal(scratchBase(repo, temp, home), temp);
  assert.ok(!existsSync(base));
  assert.equal(scratchBase(repo, temp, home, p => Number(p !== temp)), base);
  assert.ok(existsSync(base));
  assert.equal(scratchBase(repo, temp, home, p => Number(p === repo || p === home)), temp);
  assert.equal(scratchBase(repo, temp, home, p => Number(p === repo)), temp);
});

test('EC3 discovers a nested unittest with sibling and repo imports, avoiding external dependencies and fixtures', async t => {
  const repo = fixture(t);
  mkdirSync(join(repo, 'my-tools'));
  const suite = 'import unittest\nclass Sample(unittest.TestCase):\n    def test_sum(self): self.assertEqual(a + b, 3)';
  const files = {
    'test_external.py': 'import missing_dependency\n' + suite,
    'test_unreachable.py': 'from sibling import b\n' + suite,
    'test_fixture.py': 'a = open("missing").read()\n' + suite,
    'my-tools/test_local.py': 'from root_module import a\nfrom sibling import b\n' + suite,
    'my-tools/sibling.py': 'b = 2',
    'root_module.py': 'a = 1',
  };
  for (const [file, src] of Object.entries(files)) writeFileSync(join(repo, file), src);
  assert.match(detect(repo, Object.keys(files))[0]?.command ?? '', /my-tools -p test_local\.py/);
  const { ec3, ec4 } = await ciBench(repo, { mode: 'full', runs: 1 });
  assert.equal(ec3.probes[0]?.exitCode, 0);
  assert.ok('passCount' in ec4 && ec4.passCount === 1);
});

test('ranked cuts separate the top waiter from the slowest job and group exact workflow paths', async t => {
  const repo = fixture(t), file = join(repo, 'jobs.json');
  const snapshot = record(parseJson(readFileSync(actionsJson, 'utf8')));
  const run = rows(snapshot['runs'])[0];
  assert.ok(run);
  const [first, second] = rows(run['jobs']);
  const jobs = [
    { ...first, name: 'queue', started_at: '2026-01-01T00:02:40Z', completed_at: '2026-01-01T00:02:50Z' },
    { ...second, name: 'compile', completed_at: '2026-01-01T00:02:40Z' },
  ];
  writeFileSync(file, JSON.stringify({ ...snapshot, runs: [{ ...run, jobs }] }));
  workflow(repo, 'on: pull_request');
  writeFileSync(join(repo, '.github/workflows/<other>.yml'), 'on: pull_request');
  writeFileSync(join(repo, 'empty.test.js'), 'test("empty", () => {})');
  const report = await ciBench(repo, { actionsJson: file });
  const [wait, compute, group, audit] = report.cutPlan;
  assert.deepEqual(report.cutPlan.map(c => c.id), ['queue', 'compute', 'GHA_MISSING_CONCURRENCY_BLOCK', 'test-value']);
  assert.match(wait?.evidence ?? '', /p50 .*queue \(60s total\)/);
  assert.match(compute?.evidence ?? '', /compile .*60s/);
  assert.ok((wait?.estimatedCutPct ?? 0) > (compute?.estimatedCutPct ?? 0));
  assert.deepEqual(group?.files, ['.github/workflows/<other>.yml', '.github/workflows/check.yml']);
  assert.match(audit?.command ?? '', /node bin\/siso.ts ci-bench --repo=.*--audit-test-value/);
  const html = ciBenchHtml([report]);
  assert.match(html, /Ranked cut plan/);
  assert.match(html, /&lt;other&gt;/);
  assert.doesNotMatch(html, /<other>/);
});

test('cache cuts use successful low-reuse probes only and native cuts identify their workflow', async t => {
  const repo = fixture(t);
  mkdirSync(join(repo, 'crates'));
  workflow(repo, 'run: node bin/siso.ts check');
  const report = await ciBench(repo, { mode: 'full', runs: 1, commands: [{ name: 'sample', command: 'true' }] });
  const probe = report.ec3.probes[0];
  assert.ok(probe);
  assert.deepEqual(report.ec7.unactivatedNative, ['check.yml']);
  probe.cacheReuseRatio = 1;
  assert.ok(cutPlan(report, repo).some(c => c.id === 'cache'));
  assert.ok(cutPlan(report, repo).some(c => c.id === 'GHA_UNACTIVATED_NATIVE_CRATES'));
  probe.exitCode = 1;
  assert.ok(!cutPlan(report, repo).some(c => c.id === 'cache'));
});

test('fleet rejects out-of-range concurrency, worker failures and multi-repo baseline writes', t => {
  const repo = fixture(t);
  for (const n of ['0', '9', '2.5']) assert.equal(cli('--repos', repo, '--concurrency', n).status, 2);
  assert.equal(cli('--repos', repo, '--write-baseline').status, 2);
  assert.ok(!existsSync(join(repo, '.github/ci-bench.baseline.json')));
  assert.equal(cli('--repos', repo + ',' + join(repo, 'absent')).status, 2);
});

test('EC1 v3 detectors catch all 6 planted 10x CI smells and clear on clean fixes', async (t) => {
  const cases: readonly (readonly [string, string, string])[] = [
    [
      'GHA_WHOLE_WORKFLOW_DIFF_GATE',
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  plan:
    runs-on: ubuntu-24.04
    steps:
      - run: git diff --name-only "$BASE" HEAD -- src/ .github/workflows/check.yml`,
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  plan:
    runs-on: ubuntu-24.04
    steps:
      - run: git diff --name-only "$BASE" HEAD -- src/ scripts/build.sh`,
    ],
    [
      'GHA_RUNNER_TIER_POLLUTION',
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  heavy:
    runs-on: \${{ vars.CHECKS_RUNS_ON || 'ubuntu-lite' }}
    timeout-minutes: 25
    steps:
      - run: echo ok`,
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  heavy:
    runs-on: \${{ vars.HEAVY_RUNS_ON || 'ubuntu-24.04' }}
    timeout-minutes: 25
    steps:
      - run: echo ok`,
    ],
    [
      'GHA_EPHEMERAL_CARGO_TARGET',
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  rust:
    runs-on: ubuntu-24.04
    env:
      CARGO_TARGET_DIR: \${{ runner.temp }}/cargo-target
    steps:
      - run: cargo nextest run`,
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  rust:
    runs-on: ubuntu-24.04
    steps:
      - uses: Swatinem/rust-cache@v2
      - run: cargo nextest run`,
    ],
    [
      'GHA_DEAD_CACHE_SAVE',
      `on:
  pull_request:
  push:
    branches: [main]
concurrency:
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
jobs:
  heavy:
    if: github.event_name != 'push'
    runs-on: ubuntu-24.04
    steps:
      - if: github.ref == 'refs/heads/main'
        uses: actions/cache/save@v4
        with:
          path: .out/warm
          key: warm-\${{ github.sha }}`,
      `on:
  pull_request:
  push:
    branches: [main]
concurrency:
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
jobs:
  fast:
    if: github.event_name == 'pull_request' || github.event_name == 'push'
    runs-on: ubuntu-24.04
    steps:
      - if: github.event_name == 'push' && github.ref == 'refs/heads/main'
        uses: actions/cache/save@v4
        with:
          path: .out/warm
          key: warm-\${{ github.sha }}`,
    ],
    [
      'GHA_LOW_MAX_PARALLEL',
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  cores:
    runs-on: ubuntu-24.04
    strategy:
      max-parallel: 2
      matrix:
        include:
          - { core: a }
          - { core: b }
          - { core: c }
          - { core: d }
    steps:
      - run: echo ok`,
      `on: pull_request
concurrency:
  cancel-in-progress: true
jobs:
  cores:
    runs-on: ubuntu-24.04
    strategy:
      max-parallel: 8
      matrix:
        include:
          - { core: a }
          - { core: b }
          - { core: c }
          - { core: d }
    steps:
      - run: echo ok`,
    ],
  ];

  for (const [id, bad, clean] of cases) {
    const repo = fixture(t);
    workflow(repo, bad);
    const badReport = await ciBench(repo);
    assert.ok(badReport.ec1.workflows.some((f) => f.id === id), `expected ${id} on planted workflow`);
    assert.ok(badReport.cutPlan.some((c) => c.id === id && c.action.length > 10), `expected cutPlan remedy for ${id}`);
    workflow(repo, clean);
    const cleanReport = await ciBench(repo);
    assert.ok(!cleanReport.ec1.workflows.some((f) => f.id === id), `expected ${id} cleared on fixed workflow`);
  }

  // 6th detector: GHA_STALE_AUDITED_KIT
  const kitRepo = fixture(t);
  mkdirSync(join(kitRepo, 'ops/ci'), { recursive: true });
  writeFileSync(join(kitRepo, 'kit.lock'), JSON.stringify({ bedrockRef: 'deadbeef1234567890abcdef1234567890abcdef' }));
  writeFileSync(join(kitRepo, 'ops/ci/cache.ts'), "export const AUDITED_KIT = '1111111111111111';\n");
  const stale = await ciBench(kitRepo);
  assert.ok(stale.ec1.workflows.some((f) => f.id === 'GHA_STALE_AUDITED_KIT' && f.file === 'ops/ci/cache.ts'));
  const staleCut = stale.cutPlan.find((c) => c.id === 'GHA_STALE_AUDITED_KIT');
  assert.ok(staleCut && staleCut.files?.includes('ops/ci/cache.ts'));
  // Exact prefix match clears the smell.
  writeFileSync(join(kitRepo, 'ops/ci/cache.ts'), "export const AUDITED_KIT = 'deadbeef1234';\n");
  const fresh = await ciBench(kitRepo);
  assert.ok(!fresh.ec1.workflows.some((f) => f.id === 'GHA_STALE_AUDITED_KIT'));
});

test('GHA_LOW_MAX_PARALLEL flags landing workflows and obeys the machines lock elsewhere', async (t) => {
  const note = ' # landings wait for the same machines';
  const text = (on: string, limit: string, job = 'cores') =>
    `on:${on}\njobs:\n  ${job}:\n    runs-on: ubuntu-24.04\n    strategy:\n      max-parallel: ${limit}\n      matrix:\n        core: [a, b, c, d]\n`;
  const cron = "\n  schedule:\n    - cron: '29 5 * * *' # nightly UTC";
  const cases: readonly (readonly [string, string, boolean])[] = [
    ['landing', text(' [pull_request, push]', '2'), true],
    ['landing, one at a time', text('\n  pull_request:\n  push:\n    branches: [main]', '1'), true],
    ['merge queue', text('\n  merge_group:', '2'), true],
    ['called by another workflow', text('\n  workflow_call:', '2'), true],
    ['list at the left edge', text('\n- schedule\n- push', '2'), true],
    ['schedule beside a pull request', text(`${cron}\n  pull_request:`, '2'), true],
    ['some other comment', text(' pull_request', '2 # keep it slow'), true],
    ['note on another line', text(' pull_request', `2\n     ${note}`), true],
    ['note in the workflow that earns fast', text(' pull_request', `2${note}`, 'fast'), true],
    ['no trigger at all', text('', '2'), true],
    ['schedule', text(cron, '2'), false],
    ['schedule or by hand', text(`${cron}\n  workflow_dispatch:\n    inputs:\n      push:\n        type: string`, '2'), false],
    ['by hand, inline', text(' [schedule, workflow_dispatch]', '1'), false],
    ['lock note on a path-filtered pull request', text("\n  pull_request:\n    paths: ['packages/x/**']", `2${note}`), false],
  ];
  for (const [name, source, caught] of cases) {
    const repo = fixture(t);
    workflow(repo, source);
    const ids = new Set((await ciBench(repo)).ec1.workflows.map((f) => f.id));
    for (const id of ['GHA_LOW_MAX_PARALLEL', 'GHA_CONCURRENCY_CAP']) assert.equal(ids.has(id), caught, `${id}: ${name}`);
  }
});

test('EC1 still reports a cap beside an excused one, and a cap in a matrix of any size', async t => {
  const repo = fixture(t);
  const jobs = (second: string) => 'on: pull_request\njobs:\n  a:\n    strategy:\n      max-parallel: 2 # landings wait for the same machines\n' +
    `  b:\n    strategy:\n      max-parallel: ${second}\n`;
  for (const [second, caught] of [['1 # scarce macs', true], ['2 # landings wait for the same machines', false], ['8', false]] as const) {
    workflow(repo, jobs(second));
    assert.equal((await ciBench(repo)).ec1.workflows.some((f) => f.id === 'GHA_CONCURRENCY_CAP'), caught, second);
  }
});

test('EC1 catches a slow Rust linker and accepts every way of setting a fast one', async t => {
  const job = (steps: string, runner = 'ubuntu-24.04', env = '') =>
    `on: push\njobs:\n  rust:\n    runs-on: ${runner}\n${env}    steps:\n      - run: ${steps}\n`;
  const env = (line: string) => `    env:\n      ${line}\n`;
  const windows = '[target.x86_64-pc-windows-msvc]\nlinker = "rust-lld"\n';
  const linux = '[target.x86_64-unknown-linux-gnu]\nrustflags = ["-C", "link-arg=-fuse-ld=mold"]\n';
  const cases: [name: string, source: string, caught: boolean, files?: Record<string, string>][] = [
    ['plain build', job('cargo build --release'), true],
    ['plain test', job('cargo test --locked'), true],
    ['nextest', job('cargo nextest run'), true],
    ['runner from a matrix', job('cargo test\n    strategy:\n      matrix:\n        os: [ubuntu-24.04]', '${{ matrix.os }}'), true],
    ['flags that set no linker', job('RUSTFLAGS="-C target-feature=+crt-static" cargo build'), true],
    ['Rust before 1.90', job('cargo test', 'ubuntu-24.04', env('RUSTUP_TOOLCHAIN: 1.89.0')), true],
    ['new Rust, musl target', job('cargo build --target x86_64-unknown-linux-musl', 'ubuntu-24.04', env('RUSTUP_TOOLCHAIN: 1.95.0')), true],
    ['new Rust, Arm runner', job('cargo test', 'ubuntu-24.04-arm', env('RUSTUP_TOOLCHAIN: 1.95.0')), true],
    ['one old Rust beside a new one', job('cargo +1.80.0 test && cargo +1.95.0 test'), true],
    ['a linker for Windows only', job('cargo test'), true, { '.cargo/config.toml': windows }],
    ['a script that sets none', job('bash ci/setup.sh && cargo test'), true, { 'ci/setup.sh': '# lld would help: -fuse-ld=lld\necho ok' }],
    ['macOS', job('cargo test', 'macos-15'), false],
    ['no build or test', job('cargo fmt --check'), false],
    ['lld', job('cargo build', 'ubuntu-24.04', env('RUSTFLAGS: -C link-arg=-fuse-ld=lld')), false],
    ['mold', job('cargo test', 'ubuntu-24.04', env('RUSTFLAGS: "-Clink-arg=-fuse-ld=mold"')), false],
    ['linker variable', job('cargo test', 'ubuntu-24.04', env('CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: rust-lld')), false],
    ['bundled rust-lld', job('RUSTFLAGS="-C linker=rust-lld -C linker-flavor=ld.lld" cargo build --target x86_64-unknown-linux-musl'), false],
    ['mold action', job('cargo test\n      - uses: rui314/setup-mold@v1'), false],
    ['Rust 1.90 on x64 has lld already', job('cargo test', 'ubuntu-24.04', env('RUSTUP_TOOLCHAIN: 1.90.0')), false],
    ['toolchain file', job('cargo test'), false, { 'rust-toolchain.toml': '[toolchain]\nchannel = "1.95.0"\n' }],
    ['cargo config', job('cargo test'), false, { '.cargo/config.toml': windows + linux }],
    ['repository script', job('bash ci/setup.sh && cargo test'), false, { 'ci/setup.sh': 'echo "RUSTFLAGS=-Clink-arg=-fuse-ld=lld" >> "$GITHUB_ENV"' }],
  ];
  for (const [name, source, caught, files] of cases) {
    const repo = fixture(t);
    for (const [path, body] of Object.entries(files ?? {})) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), body);
    }
    workflow(repo, source);
    const report = await ciBench(repo);
    assert.equal(report.ec1.workflows.some((f) => f.id === 'GHA_RUST_SLOW_LINKER'), caught, name);
    if (caught) assert.match(report.cutPlan.find((c) => c.id === 'GHA_RUST_SLOW_LINKER')?.action ?? '', /lld or mold/);
  }
});

test('EC1 asks a pull request workflow for a concurrency block, once', async t => {
  const block = 'GHA_MISSING_CONCURRENCY_BLOCK', field = 'GHA_MISSING_CANCEL_IN_PROGRESS';
  const jobs = 'jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo ok\n';
  const cases: [name: string, source: string, ids: string[]][] = [
    ['no block', 'on: pull_request\n' + jobs, [block]],
    ['no block, path filters', "on:\n  pull_request:\n    paths: ['x/**']\n  push:\n" + jobs, [block]],
    ['block that never cancels', 'on: pull_request\nconcurrency:\n  group: x\n  cancel-in-progress: false\n' + jobs, [field]],
    ['block that cancels', 'on: pull_request\nconcurrency:\n  group: x\n  cancel-in-progress: true\n' + jobs, []],
    ['job that cancels', 'on: pull_request\n' + jobs + '    concurrency:\n      group: x\n      cancel-in-progress: true\n', []],
    ['push only', 'on: push\n' + jobs, []],
  ];
  for (const [name, source, ids] of cases) {
    const repo = fixture(t);
    workflow(repo, source);
    assert.deepEqual((await ciBench(repo)).ec1.workflows.map((f) => f.id), ids, name);
  }
});

test('coverage reports each repository and --require-coverage fails until every one has a baseline', t => {
  const bare = fixture(t), full = fixture(t);
  const sha = 'a'.repeat(40);
  workflow(bare, 'on: push');
  writeFileSync(join(bare, '.github/workflows/basics.yml'), 'jobs:\n  basics:\n    uses: someone/copy/.github/workflows/basics.yml@v1\n');
  writeFileSync(join(full, '.github/workflows/basics.yml'),
    `jobs:\n  basics:\n    uses: siso-os/siso-ecosystem/.github/workflows/basics.yml@${sha} # v1\n`);
  writeFileSync(join(full, 'kit.lock'), JSON.stringify({ kitVersion: '3.1.4' }));
  writeFileSync(join(full, 'bedrock-ci.json'), '{}');
  assert.equal(cli('--repo', full, '--write-baseline').status, 0);

  const html = join(bare, 'out.html');
  const failed = cli('--repos', [bare, full].join(','), '--require-coverage', '--json', '--html', html);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, new RegExp('No ci-bench baseline: ' + basename(bare) + '\\n'));
  const coverage = record(record(parseJson(failed.stdout))['coverage']);
  const { repos, ...shares } = coverage;
  assert.deepEqual(shares, { baselineCoveragePct: 50, contractCoveragePct: 50, kitCoveragePct: 50, basicsPinnedPct: 50, zeroSmellPct: 100 });
  const [a, b] = rows(repos);
  assert.deepEqual([a?.['repo'], a?.['hasBaseline'], a?.['hasKitLock'], a?.['basics']], [basename(bare), false, false, 'fork']);
  assert.deepEqual(rows(a?.['findings']).map((f) => f['id']), ['GHA_MISSING_BASELINE_RATCHET']);
  assert.deepEqual(b, {
    repo: basename(full), hasKitLock: true, kitVersion: '3.1.4', hasBedrockCi: true, hasBaseline: true,
    baselinePath: '.github/ci-bench.baseline.json', hasBasics: true, basics: 'pinned', basicsRef: sha,
    smellCount: 0, queueWaitP50Sec: null, computeP50Sec: null, findings: [],
  });
  assert.match(readFileSync(html, 'utf8'), /<h2>Coverage<\/h2>[\s\S]*Baseline 50%/);

  const passed = cli('--repo', full, '--require-coverage');
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /Coverage\nRepository +Kit[\s\S]*3\.1\.4[\s\S]*Baseline 100%/);
  // The missing ratchet is a coverage row, never a smell, so no existing baseline moves.
  const plain = cli('--repo', bare, '--json');
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /MISSING_BASELINE_RATCHET|"coverage"/);
});

test('vs-oss ranks each measured metric against the leaders and leaves the rest unmeasured', t => {
  const limits = { coldP50Ms: null, warmP50Ms: null, flakeRatePct: null, powerScore: 100 };
  const leader = (repo: string, computeP50Sec: number, queueWaitP50Sec: number | null, smellCount: number) =>
    ({ repo, commit: '', source: '', measuredAt: '', archived: false, runs: 1, smellCount, computeP50Sec, queueWaitP50Sec });
  const leaders = [leader('x/slow', 200, 0, 9), leader('x/fast', 50, 4, 3), leader('x/none', 100, null, 3)];
  const thresholds = { ...limits, computeP50Sec: 100, queueWaitP50Sec: 2, smellCount: 0 };
  const [compute, wait, smells] = compareToOss([{ repo: 'mine', thresholds }], leaders).repos[0]?.standings ?? [];
  assert.deepEqual(compute, {
    metric: 'computeP50Sec', current: 100, rank: 2, of: 4, percentile: 66.67, leader: { repo: 'x/fast', value: 50 }, gapToFirst: 50,
    against: [
      { repo: 'x/fast', value: 50, ratio: 2, verdict: 'worse' },
      { repo: 'x/none', value: 100, ratio: 1, verdict: 'tied' },
      { repo: 'x/slow', value: 200, ratio: 0.5, verdict: 'better' },
    ],
  });
  assert.deepEqual([wait?.of, wait?.rank, wait?.gapToFirst, wait?.against[0]?.ratio], [3, 2, 2, null]);
  assert.deepEqual([smells?.rank, smells?.percentile, smells?.gapToFirst, smells?.leader.repo], [1, 100, -3, 'x/fast']);
  const [unmeasured] = compareToOss([{ repo: 'mine', thresholds: { ...thresholds, computeP50Sec: null } }], leaders).repos[0]?.standings ?? [];
  assert.deepEqual([unmeasured?.current, unmeasured?.rank, unmeasured?.gapToFirst, unmeasured?.against], [null, null, null, []]);

  const repo = fixture(t), html = join(repo, 'out.html');
  const once = () => cli('--repo', repo, '--vs-oss', '--actions-json', actionsJson, '--html', html);
  const shown = once();
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, once().stdout);
  assert.match(shown.stdout, /Against open source\n[\s\S]*smellCount +0 +1 of 7 +100%/);
  assert.match(readFileSync(html, 'utf8'), /<h2>Open source baselines<\/h2>[\s\S]*sharkdp\/hyperfine/);
  for (const row of OSS_BASELINES) {
    assert.equal(row.source, `https://api.github.com/repos/${row.repo}/actions/runs`);
    assert.match(row.commit, /^[0-9a-f]{40}$/);
    assert.match(row.measuredAt, /^\d{4}-\d{2}-\d{2}T[\d:]+Z$/);
  }
});

test('Bedrock stays within the committed fast CI benchmark baseline', async () => {
  const root = join(import.meta.dirname, '../..');
  const diff = compareCiBench(await ciBench(root), join(root, '.github/ci-bench.baseline.json'));
  assert.deepEqual(diff.filter(d => d.status === 'regressed'), []);
});
