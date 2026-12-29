// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ciBench } from '../ci-bench.ts';
import { ciBenchHtml, ciBenchMarkdown, compareCiBench, powerText } from './report.ts';
import { computePowerScore, parseCoverage, parseMutationSummary, type PowerScoreInput } from './power-score.ts';

const full: PowerScoreInput = { mutationKillRate: 80, coveragePct: 90, leadTimeMin: 0, smellCount: 0, zeroAssertions: 0, flakeRatePct: 0 };
const nothing = { mutationKillRate: null, coveragePct: null, leadTimeMin: null, flakeRatePct: null };
function folder(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'power-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.github/workflows'), { recursive: true });
  mkdirSync(join(repo, 'coverage'));
  return repo;
}
const cli = (args: readonly string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [join(import.meta.dirname, '../../../bin/siso-ci-bench.ts'), ...args], {
    encoding: 'utf8', env: { PATH: process.env['PATH'], ...env },
  });

test('a complete score weighs all four parts', () => {
  // 0.35 * 80 + 0.25 * 90 + 0.25 * 100 + 0.15 * 100
  assert.deepEqual(computePowerScore(full), {
    value: 90.5, status: 'complete', missing: [], parts: { mutationKillRate: 80, coveragePct: 90, leadTimeMin: 100, hygiene: 100 },
  });
  const wait = (leadTimeMin: number) => computePowerScore({ ...full, leadTimeMin }).parts.leadTimeMin;
  assert.deepEqual([0, 5, 15, 60, 600].map(wait), [100, 56.4, 32.6, 0, 0]);
});

test('hygiene loses points for smells, empty tests and flakes, at most 40', () => {
  const hygiene = (more: Partial<PowerScoreInput>) => computePowerScore({ ...full, ...more }).parts.hygiene;
  assert.equal(hygiene({ smellCount: 2, zeroAssertions: 3, flakeRatePct: 4 }), 80);
  assert.equal(hygiene({ smellCount: 500 }), 60);
  assert.equal(hygiene({ smellCount: 1, flakeRatePct: null }), 96);
});

test('a missing part is named and never counted as zero or as full marks', () => {
  const some = computePowerScore({ ...full, mutationKillRate: null, leadTimeMin: null });
  assert.deepEqual([some.value, some.status, some.missing], [93.8, 'partial', ['mutationKillRate', 'leadTimeMin']]); // (22.5 + 15) / 0.4
  assert.deepEqual([some.parts.mutationKillRate, some.parts.leadTimeMin], [null, null]);
  const bare = computePowerScore({ ...nothing, smellCount: 5, zeroAssertions: 0 });
  assert.deepEqual([bare.value, bare.missing.length], [80, 3]);
  assert.match(powerText(bare), /^80\/100 \(partial, not measured: mutation kill rate, coverage, lead time\)$/);
  assert.equal(computePowerScore({ ...full, coveragePct: 0 }).missing.length, 0, 'a measured zero is a measurement');
});

test('numbers that cannot be are refused', () => {
  for (const bad of [{ coveragePct: 101 }, { mutationKillRate: 101 }, { leadTimeMin: -1 }, { smellCount: Number.NaN }]) {
    assert.throws(() => computePowerScore({ ...full, ...bad }), RangeError);
  }
});

test('coverage is read from Istanbul and lcov, and an empty report measures nothing', () => {
  assert.equal(parseCoverage('{"total":{"lines":{"total":8,"covered":6,"pct":75}}}'), 75);
  for (const none of ['{"total":{"lines":{"pct":"Unknown"}}}', '{}', '', 'SF:a.ts\nLF:0\nLH:0\nend_of_record\n', 'LF:1\nLH:9\n']) {
    assert.equal(parseCoverage(none), null, none);
  }
  assert.equal(parseCoverage('SF:a.ts\nDA:1,1\nLF:3\nLH:3\nend_of_record\nSF:b.ts\nLF:1\nLH:0\nend_of_record\n'), 75);
  assert.equal(parseCoverage('SF:a.ts\r\nDA:1,4\r\nDA:2,0\r\nend_of_record\r\n'), 50, 'lines are counted when there are no totals');
});

test('the kill rate is read from our own summary and from Stryker', () => {
  assert.equal(parseMutationSummary('{"killRatePct":87.5}'), 87.5);
  const mutants = ['Killed', 'Timeout', 'Survived', 'NoCoverage', 'Ignored', 'CompileError'].map((status) => ({ status }));
  assert.equal(parseMutationSummary(JSON.stringify({ files: { 'a.ts': { mutants } } })), 50);
  for (const none of ['{}', '{"killRatePct":null}', '{"files":{}}']) assert.equal(parseMutationSummary(none), null);
});

test('the ratchet refuses a lower score, a part that is no longer measured, and nothing else', async (t) => {
  const repo = folder(t), file = join(repo, 'before.json');
  const report = await ciBench(repo);
  const status = (before: PowerScoreInput, now: PowerScoreInput, keep = true) => {
    const old = computePowerScore(before);
    const thresholds = { ...report.thresholds, powerScore: old.value };
    writeFileSync(file, JSON.stringify({ schema: report.schema, ...(keep && { powerScore: old }), thresholds }));
    const powerScore = computePowerScore(now);
    const next = { ...report, powerScore, thresholds: { ...report.thresholds, powerScore: powerScore.value } };
    return compareCiBench(next, file).find((d) => d.metric === 'powerScore')?.status;
  };
  assert.equal(status(full, { ...full, mutationKillRate: 60 }), 'regressed', 'lower is worse');
  assert.equal(status(full, { ...full, mutationKillRate: 60 }, false), 'regressed', 'also when the baseline holds thresholds alone');
  assert.equal(status(full, { ...full, mutationKillRate: 95 }), 'improved', 'higher is better');
  assert.equal(status(full, { ...full, mutationKillRate: 78 }), 'steady', 'a point is noise');
  assert.equal(status(full, { ...full, mutationKillRate: null }), 'regressed', 'dropping a weak part raises the score, and is refused');
  assert.equal(status({ ...full, mutationKillRate: null }, full), 'unmeasured', 'the first measurement of a part is no loss');
  const { powerScore: _, ...older } = report.thresholds;
  writeFileSync(file, JSON.stringify({ schema: report.schema, thresholds: older }));
  assert.ok(compareCiBench(report, file).every((d) => d.status === 'steady' || d.status === 'unmeasured'), 'a baseline without the score still works');
});

test('coverage lying in the repo is found, and a named file must hold a number', async (t) => {
  const repo = folder(t), lcov = join(repo, 'coverage/lcov.info'), summary = join(repo, 'coverage/coverage-summary.json');
  assert.equal((await ciBench(repo)).powerScore.parts.coveragePct, null);
  writeFileSync(lcov, 'SF:a.ts\nLF:4\nLH:1\nend_of_record\n');
  assert.equal((await ciBench(repo)).powerScore.parts.coveragePct, 25);
  writeFileSync(summary, '{"total":{"lines":{"pct":75}}}');
  assert.equal((await ciBench(repo)).powerScore.parts.coveragePct, 75);
  writeFileSync(summary, '{"total":');
  assert.equal((await ciBench(repo)).powerScore.parts.coveragePct, 25, 'a broken file is passed over');
  await assert.rejects(ciBench(repo, { coverageFile: summary }), SyntaxError);
  writeFileSync(summary, '{}');
  await assert.rejects(ciBench(repo, { coverageFile: summary }), /no line coverage/);
});

test('the command writes a summary page, keeps JSON clean and leaves the local score out of a baseline', (t) => {
  const repo = folder(t), page = join(repo, 'page.md'), kills = join(repo, 'kills.json');
  writeFileSync(kills, '{"killRatePct":50}');
  const args = ['--repo', repo, '--mutation-summary', kills, '--github-summary'];
  const printed = cli(args);
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /^## CI benchmark\n\n\| Repository \| Power \|[^\n]+\n\| --- \|[^\n]+\n\| power-\w+ \| 65\/100 \| coverage, lead time \|/);
  assert.equal(cli([...args, '--json']).status, 2, 'two documents on one stream');
  const saved = cli([...args, '--json'], { GITHUB_STEP_SUMMARY: page });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).powerScore.value, 65);
  assert.equal(readFileSync(page, 'utf8'), printed.stdout);
  assert.equal(cli(['--repo', repo, '--write-baseline']).status, 0);
  assert.equal(JSON.parse(readFileSync(join(repo, '.github/ci-bench.baseline.json'), 'utf8')).thresholds.powerScore, null);
});

test('the pages show the score, mark a partial one and escape names', async (t) => {
  const report = { ...await ciBench(folder(t)), repo: 'a|<b>' };
  assert.match(ciBenchHtml([report]), /<th>Power<\/th>[^]*<td>100\*<\/td>[^]*Power 100\/100 \(partial/);
  assert.match(ciBenchMarkdown([report]), /\| a\\\|&lt;b> \| 100\/100 \|/);
});
