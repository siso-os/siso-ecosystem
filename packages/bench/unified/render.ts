// SPDX-License-Identifier: MIT
// Output formatters, Shields.io v1 badge emitter, and pointsPerEdit agent punch-list ranker.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixGroups } from '../../code-grader/index.ts';
import type { Facts, GradeReport } from '../../code-grader/index.ts';
import { writeFileWhole } from '../../contract/contract.api.ts';
import { SIGNALS_L1_TO_4 } from './hygiene.ts';
import { round2, UNIFIED_AGENT_SCHEMA } from './types.ts';
import type {
  AgentFixItem,
  BenchBadges,
  CeilingHit,
  DimensionScore,
  DimensionStatus,
  UnifiedBenchScorecard,
} from './types.ts';

function badgeColor(score: number): string {
  if (score >= 90) return 'brightgreen';
  if (score >= 80) return 'green';
  if (score >= 70) return 'yellowgreen';
  if (score >= 60) return 'yellow';
  if (score >= 50) return 'orange';
  return 'red';
}

export function buildBadges(overall: number, grade: string): BenchBadges {
  const color = badgeColor(overall);
  return {
    score: { schemaVersion: 1, label: 'bedrock score', message: `${overall}/100`, color },
    grade: { schemaVersion: 1, label: 'bedrock grade', message: grade, color },
  };
}

export function emitBadges(card: UnifiedBenchScorecard, outDir: string): readonly string[] {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const scorePath = join(dir, 'bedrock-score.json');
  const gradePath = join(dir, 'bedrock-grade.json');
  writeFileWhole(scorePath, `${JSON.stringify(card.badges.score, null, 2)}\n`);
  writeFileWhole(gradePath, `${JSON.stringify(card.badges.grade, null, 2)}\n`);
  return [scorePath, gradePath];
}

function collectCeilingFixes(
  rawOverall: number,
  overall: number,
  ceilings: readonly CeilingHit[],
  seenIds: Set<string>,
): Omit<AgentFixItem, 'rank'>[] {
  const items: Omit<AgentFixItem, 'rank'>[] = [];
  for (const c of ceilings) {
    if (!c.binding) continue;
    const withoutThis = ceilings
      .filter((x) => x !== c && x.binding)
      .reduce((acc, x) => Math.min(acc, x.ceiling), rawOverall);
    const directGain = round2(Math.max(0, withoutThis - overall));
    const pointsGain = directGain > 0 ? directGain : round2(Math.max(0, rawOverall - c.ceiling));
    const editCount = Math.max(1, c.count);
    seenIds.add(c.id);
    items.push({
      id: c.id,
      dimension: c.dimension,
      kind: 'ceiling',
      title: `Lift <= ${c.ceiling} ceiling: ${c.reason}`,
      why: c.reason,
      exactFix: c.fix,
      ceiling: c.ceiling,
      pointsGain,
      editCount,
      pointsPerEdit: round2(pointsGain / editCount),
      samples: c.samples.slice(0, 3),
    });
  }
  return items;
}

function collectFindingFixes(
  dimensions: readonly DimensionScore[],
  denom: number,
  seenIds: Set<string>,
): Omit<AgentFixItem, 'rank'>[] {
  const items: Omit<AgentFixItem, 'rank'>[] = [];
  for (const d of dimensions) {
    for (const f of d.findings) {
      if (seenIds.has(f.id) || f.penalty <= 0) continue;
      seenIds.add(f.id);
      const pointsGain = round2(f.penalty / denom);
      const editCount = Math.max(1, f.count);
      items.push({
        id: f.id,
        dimension: d.id,
        kind: 'finding',
        title: f.message,
        why: f.message,
        exactFix: f.fix,
        ceiling: null,
        pointsGain,
        editCount,
        pointsPerEdit: round2(pointsGain / editCount),
        samples: f.samples.slice(0, 3),
      });
    }
  }
  return items;
}

function collectSignalFixes(
  grade: GradeReport,
  facts: Facts,
  denom: number,
  seenIds: Set<string>,
): Omit<AgentFixItem, 'rank'>[] {
  const items: Omit<AgentFixItem, 'rank'>[] = [];
  const cgGroups = fixGroups(grade, facts, SIGNALS_L1_TO_4, { cmd: 'node bin/bedrock-bench.ts .', samples: 3 });
  for (const g of cgGroups) {
    if (g.kind !== 'signal' || g.layer > 4 || g.pointsGain <= 0) continue;
    const id = `hygiene:${g.signalId}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const scaledGain = round2(g.pointsGain / denom);
    const editCount = Math.max(1, g.editCount);
    items.push({
      id,
      dimension: 'hygiene',
      kind: 'signal',
      title: `[${g.signalId}] ${g.title}`,
      why: g.why,
      exactFix: g.exactFix,
      ceiling: null,
      pointsGain: scaledGain,
      editCount,
      pointsPerEdit: round2(scaledGain / editCount),
      samples: g.samples.slice(0, 3).map((s) => ({ file: s.file, line: s.line, detail: s.snippet })),
    });
  }
  return items;
}

export function buildAgentPunchList(
  rawOverall: number,
  overall: number,
  ceilings: readonly CeilingHit[],
  dimensions: readonly DimensionScore[],
  grade: GradeReport,
  facts: Facts,
  measuredCount: number,
): AgentFixItem[] {
  const seenIds = new Set<string>();
  const denom = Math.max(1, measuredCount);
  const rawItems = [
    ...collectCeilingFixes(rawOverall, overall, ceilings, seenIds),
    ...collectFindingFixes(dimensions, denom, seenIds),
    ...collectSignalFixes(grade, facts, denom, seenIds),
  ];
  const sorted = rawItems.toSorted(
    (a, b) =>
      b.pointsPerEdit - a.pointsPerEdit
      || b.pointsGain - a.pointsGain
      || (a.ceiling ?? 999) - (b.ceiling ?? 999)
      || a.id.localeCompare(b.id),
  );
  return sorted.map((item, idx) => ({ rank: idx + 1, ...item }));
}

function renderBar(score: number | null, status: DimensionStatus): string {
  if (score === null || status !== 'MEASURED') return `[${'-'.repeat(10)}]`;
  const filled = Math.max(0, Math.min(10, Math.round(score / 10)));
  return `[${'#'.repeat(filled)}${'.'.repeat(10 - filled)}]`;
}

export function formatHumanScorecard(card: UnifiedBenchScorecard): string {
  const lines: string[] = [
    `BEDROCK BENCH | ${card.target.name} (${card.target.path}) | mode=${card.mode} | ${card.elapsedMs}ms`,
    `OVERALL: ${card.overall.toFixed(2)}/100 (${card.grade})`
      + (card.ceilings.length > 0 ? `  [raw ${card.rawOverall.toFixed(2)}, capped by ${card.ceilings.length} ceiling(s)]` : ''),
    '',
  ];
  if (card.ceilings.length > 0) {
    lines.push('ACTIVE CEILINGS:');
    for (const c of card.ceilings) {
      const sample = c.samples[0] ? ` (${c.samples[0].file}:${c.samples[0].line})` : '';
      lines.push(`  [<= ${c.ceiling}] ${c.id}: ${c.reason}${sample}`);
    }
    lines.push('');
  }
  lines.push('DIMENSIONS:');
  for (const d of card.dimensions) {
    const label = d.id.padEnd(15);
    const val = d.score === null ? d.status.padStart(10) : `${d.score.toFixed(1).padStart(5)}/100 `;
    lines.push(`  ${label} ${renderBar(d.score, d.status)} ${val} | ${d.summary}`);
  }
  lines.push('');
  lines.push('TOP 3 FIXES:');
  if (card.agentPunchList.length === 0) {
    lines.push('  none — all measured dimensions clean.');
  } else {
    for (const item of card.agentPunchList.slice(0, 3)) {
      const loc = item.samples[0] ? ` @ ${item.samples[0].file}:${item.samples[0].line}` : '';
      lines.push(`  ${item.rank}. [+${item.pointsPerEdit} pts/edit | ${item.id}] ${item.title}${loc}`);
      lines.push(`     fix: ${item.exactFix}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatAgentNdjson(card: UnifiedBenchScorecard, top = 10): string {
  const shown = card.agentPunchList.slice(0, top);
  const header = {
    schema: UNIFIED_AGENT_SCHEMA,
    target: card.target.name,
    mode: card.mode,
    overall: card.overall,
    rawOverall: card.rawOverall,
    grade: card.grade,
    elapsedMs: card.elapsedMs,
    ceilings: card.ceilings.map((c) => ({ id: c.id, ceiling: c.ceiling, count: c.count, binding: c.binding })),
    totalFixes: card.agentPunchList.length,
    shown: shown.length,
  };
  return `${[header, ...shown].map((obj) => JSON.stringify(obj)).join('\n')}\n`;
}
