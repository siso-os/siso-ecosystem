// SPDX-License-Identifier: MIT
import { git, pct } from './stats.ts';
import { appendFileSync, readFileSync } from 'node:fs';
import { parseJson } from '../../contract/contract.api.ts';
import { expect, record } from '../actions-timing/snapshot.ts';
import type { CiBenchReport } from '../ci-bench.ts';
import { COVERAGE_HEAD, coverageCells, coverageSummary, type Coverage } from './coverage.ts';
import { LEADER_HEAD, leaderCells, OSS_HEAD, ossCells, type VsOss } from './vs-oss.ts';

export function compareCiBench(report: CiBenchReport, path: string) {
  const prev = record(parseJson(readFileSync(path, 'utf8')));
  expect(prev['schema'] === report.schema, 'expected single CI benchmark');
  const limits = record(prev['thresholds']);
  return Object.entries(report.thresholds).map(([metric, current]) => {
    const prior = limits[metric];
    expect(prior === null || (typeof prior === 'number' && prior >= 0), 'invalid threshold ' + metric);
    const wall = metric.endsWith('Ms');
    const floor = wall ? 60 : metric.endsWith('Sec') ? 10 : 0;
    const tolerance = wall ? 0.25 : floor ? 0.15 : 0;
    let status = 'unmeasured';
    if (prior !== null) {
      if (current === null || (current - prior > prior * tolerance && current - prior > floor)) status = 'regressed';
      else status = current < prior ? 'improved' : 'steady';
    }
    return { metric, prior, current, status, delta: prior === null || current === null ? null : current - prior };
  });
}

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
function bar(input: number) {
  const value = Number.isFinite(input) ? Math.min(100, Math.max(0, input)) : 0;
  return `<svg width="90" height="8" viewBox="0 0 100 8" aria-hidden="true">
<rect width="100" height="8" fill="currentColor" opacity=".15"/><rect width="${value}" height="8" fill="var(--ink)"/></svg> ${value}%`;
}
export interface FleetSections {
  coverage?: Coverage;
  vsOss?: VsOss;
}

function tables({ coverage, vsOss }: FleetSections) {
  return [
    ...(coverage ? [{ title: 'Coverage', head: COVERAGE_HEAD, cells: coverageCells(coverage), note: coverageSummary(coverage) }] : []),
    ...(vsOss ? [
      { title: 'Against open source', head: OSS_HEAD, cells: ossCells(vsOss), note: 'Lower is better. ' + vsOss.method },
      { title: 'Open source baselines', head: LEADER_HEAD, cells: leaderCells(vsOss), note: '' },
    ] : []),
  ];
}

export function fleetText(sections: FleetSections): string {
  return tables(sections).map(({ title, head, cells, note }) => {
    const widths = head.map((name, i) => Math.max(name.length, ...cells.map((row) => row[i]?.length ?? 0)));
    const lines = [head, ...cells].map((row) => row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  ').trimEnd());
    return ['', title, ...lines, ...(note ? [note] : [])].join('\n') + '\n';
  }).join('');
}

function fleetHtml(sections: FleetSections): string {
  return tables(sections).map(({ title, head, cells, note }) =>
    `<h2>${title}</h2><div><table><thead><tr>${head.map((name) => `<th>${name}</th>`).join('')}</tr></thead><tbody>` +
    cells.map((row) => `<tr>${row.map((cell, i) => (i ? `<td>${escape(cell)}</td>` : `<th>${escape(cell)}</th>`)).join('')}</tr>`).join('') +
    `</tbody></table></div>${note ? `<p>${escape(note)}</p>` : ''}`).join('');
}

export function ciBenchHtml(reports: CiBenchReport[], extra: FleetSections = {}) {
  const rows = reports.map(
    (r) => `<tr><th>${escape(r.repo)}</th><td>${r.ec1.smellCount}</td><td>${r.ec2.queueWaitP50Sec ?? '—'}</td>
<td>${r.thresholds.warmP50Ms?.toFixed(1) ?? '—'}</td><td>${r.ec4.flakeRatePct ?? '—'}</td><td>${bar(r.ec7.reachableCutPct)}</td></tr>`,
  );
  const sections = reports.map((r) => {
    const cases = [r.ec1, r.ec2, r.ec3, r.ec4, r.ec5, r.ec6, r.ec7];
    const titles = [
      'Workflow and suite',
      'Actions capacity',
      'Cold and warm checks',
      'Variance',
      'Change scope',
      'Test value',
      'Ranked cuts',
    ];
    const actions = r.cutPlan.map(c => {
      const impact = c.estimatedCutPct === null ? '' : ' · up to ' + c.estimatedCutPct + '% of sampled job time';
      const command = c.command ? '<pre><code>' + escape(c.command) + '</code></pre>' : '';
      return `<li><strong>${escape(c.id)}${escape(impact)}</strong><br>${escape(c.evidence)}<br>${escape(c.action)}${command}</li>`;
    }).join('');
    const plan = actions ? '<ol>' + actions + '</ol>' : '<p>No targeted cuts identified from this sample.</p>';
    return (
      `<h2>${escape(r.repo)}</h2><h3>Ranked cut plan</h3>${plan}` +
      cases
        .map(
          (item, i) => `<details><summary>EC${i + 1} · ${titles[i]}</summary>
<pre>${escape(JSON.stringify(item, null, 2))}</pre></details>`,
        )
        .join('')
    );
  });
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CI benchmark</title><style>:root{color-scheme:light dark;--ink:light-dark(#005d52,#77ead7);--line:light-dark(#ccd5da,#424851)}
body{font:16px/1.55 system-ui;margin:auto;padding:16px;max-width:960px}div{overflow:auto}table{width:100%;white-space:nowrap;border-collapse:collapse}
th,td,summary{padding:12px;text-align:left;border-bottom:1px solid var(--line)}summary{cursor:pointer}summary:hover,h2{color:var(--ink)}
li{margin-bottom:1em}li,pre{overflow-wrap:anywhere}pre{white-space:pre-wrap}</style><main><h1>CI benchmark</h1><div><table><thead><tr><th>Repository</th>
<th>Smells</th><th>Wait p50 · s</th><th>Warm p50 · ms</th><th>Flake %</th><th>Potential cut</th></tr></thead>
<tbody>${rows.join('')}</tbody></table></div><p>Potential cuts are scenarios. A dash means no measurement.</p>
${fleetHtml(extra)}${sections.join('')}</main></html>`;
}

function speedup(prior: unknown, current: number | null) {
  return typeof prior === 'number' && prior > 0 && current !== null ? pct(prior - current, prior) : null;
}

export function exportCiEval(report: CiBenchReport, baseline: string, output: string, root: string, diff: ReturnType<typeof compareCiBench>) {
  const prev = record(parseJson(readFileSync(baseline, 'utf8')));
  const before = Object.fromEntries(diff.map(d => [d.metric, d.prior]));
  const after = report.thresholds;
  const deltas = Object.fromEntries(diff.map(d => [d.metric, d.delta]));
  const wall = 'totalWallP50Sec' in report.ec2 ? report.ec2.totalWallP50Sec : null;
  const previousWall = record(prev['ec2'] ?? {})['totalWallP50Sec'];
  const sample = {
    schema: 'siso.swe-ci-perf/1', recordedAt: new Date().toISOString(), repo: report.repo,
    headSha: git(root, 'rev-parse', '--verify', 'HEAD').trim() || null,
    prevRepo: prev['repo'] ?? null, before, after, deltas,
    smellsEliminated: Math.max(0, -(deltas['smellCount'] ?? 0)),
    wallSpeedupPct: speedup(previousWall, wall),
    coldSpeedupPct: speedup(before['coldP50Ms'], after.coldP50Ms),
    warmSpeedupPct: speedup(before['warmP50Ms'], after.warmP50Ms),
    flakeDelta: deltas['flakeRatePct'], parityRequired: true,
  };
  appendFileSync(output, JSON.stringify(sample) + '\n');
}
