import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import { auditSnapshots, buildBenchmarkRecipes, buildPromotionPlans, classifyFence, classifyRail, main as harvestMain, parseGithubRepo } from '../src/harvest.ts';
import { main as radarMain } from '../src/cli.ts';
import { loadRadar, type Candidate, type Radar, type Receipt } from '../src/registry.ts';
import { makeTmp } from '../../../test-support/support.ts';

const RADAR_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(RADAR_DIR, 'bin', 'siso-radar-harvest.ts');

function runHarvest(argv: string[], fetcher?: (slug: string) => { repo: string; archived: boolean; stars: number; pushedAt: string; licenseSpdx: string } | null): { status: number; stdout: string; stderr: string } {
  let stdout = '';
  let stderr = '';
  const status = harvestMain(argv, { write: (s) => (stdout += s) }, { write: (s) => (stderr += s) }, fetcher);
  return { status, stdout, stderr };
}

describe('radar --list --json flywheel adapter', () => {
  test('emits Flywheel-compatible JSON with all candidate, receipt, and run fields', () => {
    let stdout = '';
    const status = radarMain(['--list', '--json', '--radar-dir', RADAR_DIR], { write: (s) => (stdout += s) }, { write: () => {} });
    assert.equal(status, 0);
    const doc = JSON.parse(stdout) as {
      schema: string;
      candidates: Array<{
        id: string; status: string; grade: string; dimension: string; bottleneck: string | null;
        stage: string | null; receipt: string | null; verdict: string | null; measuredAt: string | null;
        ttlDays: number; repo: string | null; falsifier: string; name: string;
      }>;
    };
    assert.equal(doc.schema, 'siso.radar.list/1');
    assert.ok(doc.candidates.length >= 40);

    const workerd = doc.candidates.find((c) => c.id === 'workerd-dynamic-loader');
    assert.ok(workerd);
    assert.equal(workerd.status, 'CANDIDATE');
    assert.equal(workerd.grade, 'PRIMARY');
    assert.equal(workerd.dimension, 'D10');
    assert.equal(workerd.bottleneck, 'sandbox-spawn');
    assert.equal(workerd.stage, 'sandbox-spawn');
    assert.equal(workerd.receipt, null);
    assert.equal(workerd.verdict, 'PROMOTE');
    assert.equal(workerd.measuredAt, null);
    assert.equal(workerd.ttlDays, 30);
    assert.equal(workerd.repo, 'https://github.com/cloudflare/workerd');
    assert.ok(workerd.falsifier.length > 0);
    assert.ok(workerd.name.includes('workerd'));

    const adopted = doc.candidates.find((c) => c.id === 'pg16-rollback-per-test');
    assert.ok(adopted);
    assert.equal(adopted.status, 'ADOPT');
    assert.ok(adopted.receipt !== null);
    assert.equal(adopted.measuredAt, 'measured');
    assert.ok(adopted.verdict !== null);
  });
});

describe('self-stacking radar harvest flywheel', () => {
  test('parseGithubRepo extracts owner/repo and rejects non-GitHub URLs', () => {
    assert.equal(parseGithubRepo('https://github.com/rtk-ai/rtk'), 'rtk-ai/rtk');
    assert.equal(parseGithubRepo('https://github.com/earendil-works/gondolin.git'), 'earendil-works/gondolin');
    assert.equal(parseGithubRepo('https://example.com/foo/bar'), null);
    assert.equal(parseGithubRepo(undefined), null);
  });

  test('classifyRail routes hooks, omarchy daemons, and ecosystem targets independently', () => {
    const mk = (id: string, note: string): Candidate => ({ id, name: id, dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, falsifier: 'f', note });
    assert.equal(classifyRail(mk('a', 'via hooks.manifest')), 'harness-hooks');
    assert.equal(classifyRail(mk('b', 'opt-in cli hook')), 'harness-hooks');
    assert.equal(classifyRail(mk('c', 'claude plugin')), 'harness-hooks');
    assert.equal(classifyRail(mk('d', 'user systemd unit')), 'siso-omarchy');
    assert.equal(classifyRail(mk('e', 'via omarchy rail')), 'siso-omarchy');
    assert.equal(classifyRail(mk('f', 'mcp gateway')), 'siso-omarchy');
    assert.equal(classifyRail(mk('g', 'shared lsp')), 'siso-omarchy');
    assert.equal(classifyRail(mk('h', 'headless browser')), 'siso-omarchy');
    assert.equal(classifyRail(mk('i', 'core runtime')), 'siso-ecosystem');
  });

  test('auditSnapshots catches archived traps, unfenced copyleft licenses, exact staleness boundary, and invalid dates', () => {
    const candidates: Candidate[] = [
      { id: 'c-arch', name: 'A', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, repo: 'https://github.com/org/archived', falsifier: 'f', note: 'MIT' },
      { id: 'c-agpl', name: 'B', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, repo: 'https://github.com/org/agpl', falsifier: 'f', note: 'fast browser' },
      { id: 'c-exact180', name: 'E', dimension: 'D10', bottleneck: null, status: 'RADAR', grade: 'PRIMARY', receipt: null, repo: 'https://github.com/org/exact180', falsifier: 'f', note: 'MIT' },
      { id: 'c-stale181', name: 'S', dimension: 'D10', bottleneck: null, status: 'RADAR', grade: 'PRIMARY', receipt: null, repo: 'https://github.com/org/stale181', falsifier: 'f', note: 'MIT' },
      { id: 'c-baddate', name: 'X', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, repo: 'https://github.com/org/baddate', falsifier: 'f', note: 'MIT' },
    ];
    const alerts = auditSnapshots(candidates, {
      'org/archived': { repo: 'org/archived', archived: true, stars: 71000, pushedAt: '2026-06-01', licenseSpdx: 'Apache-2.0' },
      'org/agpl': { repo: 'org/agpl', archived: false, stars: 43000, pushedAt: '2026-12-13', licenseSpdx: 'AGPL-3.0' },
      'org/exact180': { repo: 'org/exact180', archived: false, stars: 100, pushedAt: '2026-06-16', licenseSpdx: 'MIT' },
      'org/stale181': { repo: 'org/stale181', archived: false, stars: 100, pushedAt: '2026-06-15', licenseSpdx: 'MIT' },
      'org/baddate': { repo: 'org/baddate', archived: false, stars: 50, pushedAt: 'not-a-date', licenseSpdx: 'MIT' },
    }, '2026-12-13T00:00:00Z');
    assert.deepEqual(alerts.map((a) => [a.candidateId, a.kind]), [
      ['c-arch', 'ARCHIVE_TRAP'],
      ['c-agpl', 'LICENSE_FENCE_REVIEW'],
      ['c-exact180', 'FRESH'],
      ['c-stale181', 'STALE_REPO'],
      ['c-baddate', 'FRESH'],
    ]);
  });

  test('buildBenchmarkRecipes selects only open CANDIDATE rows, preserves IDs/stages, and wraps in cap-box', () => {
    const radar = loadRadar(RADAR_DIR);
    const byId = new Map(radar.candidates.map((c) => [c.id, c]));
    const recipes = buildBenchmarkRecipes(radar, 3);
    assert.equal(recipes.length, 3);
    for (const r of recipes) {
      const c = byId.get(r.candidateId);
      assert.ok(c);
      assert.equal(c.status, 'CANDIDATE');
      assert.equal(c.receipt, null);
      assert.equal(r.stage, c.trial?.stage ?? c.bottleneck);
      assert.ok(r.capBoxCommand.includes('cap-box'));
      assert.ok(r.falsifier.length > 0);
    }
    assert.ok(recipes[0]?.stage !== null);
  });

  test('buildPromotionPlans enforces planted catches, zero false positives, source classification, and checklist', () => {
    const baseRadar = loadRadar(RADAR_DIR);
    const rtkRun = { verdict: 'PROMOTE', runs: 5, falsePositives: 0, plantedRun: { exitCodes: [1, 1, 1, 1, 1] } };
    const badPlanted = { verdict: 'PROMOTE', runs: 5, falsePositives: 0, plantedRun: { exitCodes: [1, 0, 1, 1, 1] } };
    const badFp = { verdict: 'PROMOTE', runs: 5, falsePositives: 1 };
    const mcpRun = { verdict: 'PROMOTE', runs: 5, falsePositives: 0 };
    const measuredReceipt: Receipt = {
      id: 'rc-measured', candidate: 'from-receipt', claim: 'fast', grade: 'MEASURED',
      provenance: 'test', source: 'local', machine: 'test', n: 5, verdict: 'PROMOTE',
      multiplier: null, metrics: {}, caveats: [],
    };
    const synthetic: Radar = {
      ...baseRadar,
      candidates: [
        { id: 'unproven', name: 'U', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, falsifier: 'f', note: 'MIT' },
        { id: 'rejected-run', name: 'R', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, falsifier: 'f', note: 'MIT' },
        { id: 'missed-plant', name: 'P', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, falsifier: 'f', note: 'MIT' },
        { id: 'has-fp', name: 'F', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, falsifier: 'f', note: 'MIT' },
        { id: 'rtk-hook', name: 'H', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, falsifier: 'f', note: 'PROCESS-only CLI hook via hooks.manifest' },
        { id: 'mcp-gw', name: 'G', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'PRIMARY', receipt: null, falsifier: 'f', note: 'MIT systemd gateway' },
        { id: 'from-receipt', name: 'M', dimension: 'D10', bottleneck: null, status: 'CANDIDATE', grade: 'MEASURED', receipt: 'rc-measured', falsifier: 'f', note: 'MIT core' },
      ],
      benchmarks: {
        schema: 'siso.radar.benchmarks.v2',
        receipts: { 'rc-measured': measuredReceipt },
        runs: {
          'rejected-run': { verdict: 'REJECT' },
          'missed-plant': badPlanted,
          'has-fp': badFp,
          'rtk-hook': rtkRun,
          'mcp-gw': mcpRun,
        },
      },
    };
    const plans = buildPromotionPlans(synthetic);
    assert.deepEqual(plans.map((p) => [p.candidateId, p.targetRail, p.fence, p.source]), [
      ['rtk-hook', 'harness-hooks', 'PROCESS', 'run'],
      ['mcp-gw', 'siso-omarchy', 'DIRECT', 'run'],
      ['from-receipt', 'siso-ecosystem', 'DIRECT', 'receipt'],
    ]);
    assert.equal(plans[0]?.checklist.length, 3);
    assert.ok(plans[0]?.checklist[0]?.includes('PROCESS'));
    assert.ok(plans[0]?.checklist[1]?.includes('benchmarks.json'));
    assert.ok(plans[0]?.checklist[2]?.includes('harness-hooks'));
    assert.equal(classifyFence('AGPL-3.0', ''), 'PROCESS');
    assert.equal(classifyFence('MIT', 'clean'), 'DIRECT');
  });

  test('CLI covers --help, --diff (--snapshots & --live), --plan bounds, --promote-plan, error paths, and bin entrypoint', (t) => {
    const tmp = makeTmp(t, 'radar-harvest-');
    const snapFile = join(tmp, 'snaps.json');
    writeFileSync(snapFile, JSON.stringify({
      'cloudflare/workerd': { archived: true, stargazers_count: 7200, pushed_at: '2026-12-10T12:00:00Z', license: 'Apache-2.0' },
      'pydantic/monty': { archived: false, stargazers_count: 9300, pushed_at: '2026-12-11T00:00:00Z', license: 'MIT' },
      'bad/entry': 'not-an-object',
    }));

    const helpRes = runHarvest(['--help']);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /^usage: siso-radar-harvest/);

    const noArgRes = runHarvest([]);
    assert.equal(noArgRes.status, 2);
    assert.match(noArgRes.stderr, /siso-radar-harvest: usage:/);

    const badArgRes = runHarvest(['--unknown-flag']);
    assert.equal(badArgRes.status, 2);
    assert.match(badArgRes.stderr, /siso-radar-harvest:/);

    const diffNoSource = runHarvest(['--diff', '--radar-dir', RADAR_DIR]);
    assert.equal(diffNoSource.status, 2);
    assert.match(diffNoSource.stderr, /pass --snapshots/);

    const diffRes = runHarvest(['--diff', '--snapshots', snapFile, '--radar-dir', RADAR_DIR, '--now', '2026-12-13T00:00:00Z']);
    assert.equal(diffRes.status, 1);
    const diffDoc = JSON.parse(diffRes.stdout) as { checked: number; alerts: Array<{ candidateId: string; kind: string; detail: string }> };
    assert.equal(diffDoc.checked, 2);
    const montyAlert = diffDoc.alerts.find((a) => a.candidateId === 'pydantic-monty');
    assert.ok(montyAlert);
    assert.equal(montyAlert.kind, 'FRESH');
    assert.ok(montyAlert.detail.includes('9300 stars'));
    assert.ok(montyAlert.detail.includes('MIT'));
    assert.ok(montyAlert.detail.includes('2026-12-11'));

    const seenSlugs: string[] = [];
    const liveRes = runHarvest(['--diff', '--live', '--radar-dir', RADAR_DIR, '--now', '2026-12-13T00:00:00Z'], (slug) => {
      seenSlugs.push(slug);
      return slug === 'pydantic/monty'
        ? { repo: slug, archived: false, stars: 9300, pushedAt: '2026-12-11', licenseSpdx: 'MIT' }
        : null;
    });
    assert.equal(liveRes.status, 0);
    const liveDoc = JSON.parse(liveRes.stdout) as { checked: number; alerts: Array<{ candidateId: string }> };
    assert.equal(liveDoc.checked, 1);
    assert.ok(seenSlugs.includes('pydantic/monty'));

    const planOne = runHarvest(['--plan', '--limit', '1']);
    assert.equal(planOne.status, 0);
    assert.equal((JSON.parse(planOne.stdout) as { count: number }).count, 1);

    const planZero = runHarvest(['--plan', '--limit', '0', '--radar-dir', RADAR_DIR]);
    assert.equal(planZero.status, 2);
    assert.match(planZero.stderr, /--limit/);

    const promoRes = runHarvest(['--promote-plan', '--radar-dir', RADAR_DIR]);
    assert.equal(promoRes.status, 0);
    const promoDoc = JSON.parse(promoRes.stdout) as { schema: string; count: number; plans: Array<{ candidateId: string }> };
    assert.equal(promoDoc.schema, 'siso.radar.promotion-plan/1');
    assert.ok(promoDoc.count >= 2);
    assert.ok(promoDoc.plans.some((p) => p.candidateId === 'workerd-dynamic-loader'));

    const binRes = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
    assert.equal(binRes.status, 0);
    assert.match(binRes.stdout, /^usage: siso-radar-harvest/);
  });
});
