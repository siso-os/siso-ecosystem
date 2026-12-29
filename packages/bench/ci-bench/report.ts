// SPDX-License-Identifier: MIT
import { git, pct } from './stats.ts';
import { appendFileSync, readFileSync } from 'node:fs';
import { parseJson } from '../../contract/contract.api.ts';
import { expect, record } from '../actions-timing/snapshot.ts';
import { compareRatchet } from '../ratchet.ts';
import type { CiBenchReport } from '../ci-bench.ts';

export function compareCiBench(report: CiBenchReport, path: string) {
  const prev = record(parseJson(readFileSync(path, 'utf8')));
  expect(prev['schema'] === report.schema, 'expected single CI benchmark');
  const limits = record(prev['thresholds']);
  return Object.entries(report.thresholds).map(([metric, current]) => {
    const prior = limits[metric];
    expect(prior === null || (typeof prior === 'number' && prior >= 0), 'invalid threshold ' + metric);
    const status =
      prior === null
        ? 'unmeasured'
        : current === null
          ? 'regressed'
          : compareRatchet(
              {
                category: 'ci-flow-and-cache',
                mode: 'telemetry',
                unit: metric.endsWith('Pct') ? '%' : metric.endsWith('Sec') ? 's' : metric.endsWith('Ms') ? 'ms' : 'count',
                direction: 'lower',
                tolerancePct: 0,
                currentBest: prior,
                baseline: prior,
                target10x: prior / 10,
                target100x: prior / 100,
                source: metric,
              },
              current,
            );
    return { metric, prior, current, status, delta: prior === null || current === null ? null : current - prior };
  });
}

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const bar = (value: number) => `<svg width="90" height="8" viewBox="0 0 100 8" aria-hidden="true">
<rect width="100" height="8" fill="currentColor" opacity=".15"/><rect width="${value}" height="8" fill="var(--ink)"/></svg> ${value}%`;
export function ciBenchHtml(reports: CiBenchReport[]) {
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
    const actions = r.ec7.topLevers
      .map((l) => `<li><strong>${escape(l.category)}</strong> · ${escape(l.evidence)}<br>${escape(l.action)}</li>`)
      .join('');
    return (
      `<h2>${escape(r.repo)}</h2><ol>${actions}</ol>` +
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
pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><main><h1>CI benchmark</h1><div><table><thead><tr><th>Repository</th>
<th>Smells</th><th>Wait p50 · s</th><th>Warm p50 · ms</th><th>Flake %</th><th>Potential cut</th></tr></thead>
<tbody>${rows.join('')}</tbody></table></div><p>Potential cuts are scenarios. A dash means no measurement.</p>${sections.join('')}</main></html>`;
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
