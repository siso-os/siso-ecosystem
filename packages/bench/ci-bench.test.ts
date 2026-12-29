// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { record, rows } from './actions-timing/snapshot.ts';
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

test('EC1 diagnoses all workflow risks and clears them on repair', (t) => {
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
  const { ec1 } = ciBench(repo);
  assert.equal(ec1.workflows.filter((f) => f.id.startsWith('GHA_')).length, 9);
  workflow(repo, 'on: pull_request\ncancel-in-progress: true\nuses: actions/cache@v4\npath: target/release\nrun: cargo nextest run');
  assert.equal(ciBench(repo).ec1.smellCount, 0);
  const ids = new Set(
    diagnoseText('node --test unit.test.ts\nimport "node:test"\nfor (const x of scenarios) { await run(x) }', 500).map((f) => f.id),
  );
  assert.ok(ids.has('TYPES_STRIPPED_EVERY_PROCESS'));
  assert.ok(ids.has('PROMISES_TRACKED_BY_TEST_RUNNER'));
});

test('EC2 measures attempts, wait, compute and runner occupancy independently', (t) => {
  const repo = fixture(t);
  const { ec2 } = ciBench(repo, { actionsJson });
  assert.ok('runCount' in ec2);
  assert.deepEqual(
    [ec2.runCount, ec2.attempts, ec2.queueWaitP50Sec, ec2.queueWaitP95Sec, ec2.computeP50Sec, ec2.computeP95Sec],
    [7, 8, 0, 70, 10, 70],
  );
  assert.deepEqual([ec2.firstPassGreenPct, ec2.rerunWastePct, ec2.contention.covered], [85.71, 0.54, 170]);
  assert.ok(ec2.findings.some((f) => f.id === 'SINGLE_BOX_CONTENTION'));
  assert.equal(ciBench(repo, { withActions: true }).ec2.status, 'unavailable');
});

test('EC3 and EC4 retain private caches, isolate writes and expose intermittent failures', (t) => {
  const repo = fixture(t);
  const command = `if touch "${repo}/leak"; then exit 9; fi
touch local
if [ ! -f "$TMPDIR/cache" ]; then
  node -e 'for(let i=0;i<80000000;i++) Math.sqrt(i)'
  touch "$TMPDIR/cache"
fi
if [ ! -f warm ]; then touch warm; exit 0; fi
if [ ! -f ready ]; then touch ready; exit 0; fi
if [ -f toggle ]; then rm toggle; exit 1; fi
touch toggle
node -e 'for(let i=0;i<50000000;i++) Math.sqrt(i)'`;
  const { ec3, ec4, spans } = ciBench(repo, { mode: 'full', commands: [{ name: 'sample', command }] });
  const probe = ec3.probes[0];
  assert.ok(probe && probe.cacheReuseRatio > 1 && probe.peakRssMiB > 0);
  assert.ok(ec4.flakeRatePct && ec4.flakeRatePct > 0);
  assert.equal(ec4.noisy, true);
  assert.equal(probe.exitCode, 0);
  assert.equal(ec4.failCount, 2);
  assert.equal(spans.length, 14);
  assert.ok(!existsSync(join(repo, 'local')) && !existsSync(join(repo, 'leak')));
});

test('EC5 and EC6 protect regression tests even when static hints fire', (t) => {
  const repo = fixture(t);
  writeFileSync(join(repo, 'a.test.js'), 'test.skip("missing",()=>{})');
  writeFileSync(join(repo, 'test_case.py'), 'assert True');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture', 'commit', '-qm', 'fix: cover regression');
  const { ec5, ec6 } = ciBench(repo);
  assert.equal(ec5.commitsSampled, 1);
  assert.deepEqual(ec6.zeroAssertions, ['a.test.js']);
  assert.equal(ec6.focusedOrSkipped, 1);
  assert.equal(ec6.tautologies, 1);
  assert.deepEqual(ec6.protectedGoodTests.toSorted(), ['a.test.js', 'test_case.py']);
  assert.equal(ec6.deletionPolicy, 'require-mutation-or-fault-parity');
});

test('compare and ratchet name regressions and accept tighter results', (t) => {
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
  const baseline = ciBench(repo, { actionsJson });
  baseline.thresholds.computeP50Sec = 1;
  writeFileSync(file, JSON.stringify(baseline));
  const ratchet = cli(...args, '--ratchet-from', file);
  assert.equal(ratchet.status, 1);
  assert.match(ratchet.stderr, /computeP50Sec/);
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
