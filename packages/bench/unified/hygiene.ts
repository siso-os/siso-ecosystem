// SPDX-License-Identifier: MIT
// Hygiene dimension: wraps code-grader Layers 1-4 static signals and enforces skipped-test (<=74) and prod-stub (<=65) ceilings.
import { CAPS, SIGNALS } from '../../code-grader/index.ts';
import type { GradeReport, SignalResult } from '../../code-grader/index.ts';
import { clamp100, round2 } from './types.ts';
import type { BenchHit, CeilingHit, DimensionFinding, DimensionScore } from './types.ts';

export const SIGNALS_L1_TO_4 = SIGNALS.filter((s) => s.layer >= 1 && s.layer <= 4);
export const CAPS_UNIFIED = CAPS.filter(
  (c) => c.id === 'injection-or-secret' || c.id === 'prod-stub' || c.id === 'skipped-test',
);

interface HygieneCeilingPack {
  readonly ceilings: CeilingHit[];
  readonly findings: DimensionFinding[];
  readonly skipCount: number;
  readonly stubCount: number;
}

function buildHygieneCeilings(grade: GradeReport, jsSkipHits: readonly BenchHit[]): HygieneCeilingPack {
  const ceilings: CeilingHit[] = [];
  const findings: DimensionFinding[] = [];
  const capSkip = grade.caps.find((c) => c.id === 'skipped-test');
  const skipSamples: BenchHit[] = [
    ...(capSkip?.hits ?? []).map((h) => ({ file: h.file, line: h.line, detail: 'skipped/todo test' })),
    ...jsSkipHits,
  ];
  const skipCount = (capSkip?.count ?? 0) + jsSkipHits.length;
  const capStub = grade.caps.find((c) => c.id === 'prod-stub');
  const stubCount = capStub?.count ?? 0;
  const stubSamples: BenchHit[] = (capStub?.hits ?? []).map((h) => ({ file: h.file, line: h.line, detail: 'production stub marker' }));

  if (skipCount > 0) {
    ceilings.push({
      id: 'hygiene:skipped-test',
      ceiling: 74,
      dimension: 'hygiene',
      reason: `Skipped or todo test detected (${skipCount} occurrence(s))`,
      fix: 'Remove .skip/.todo/{ skip: true } and make the test pass, or delete obsolete tests.',
      count: skipCount,
      binding: true,
      samples: skipSamples.slice(0, 5),
    });
    findings.push({
      id: 'hygiene:skipped-test',
      severity: 'critical',
      message: `${skipCount} skipped/todo test(s) trigger hard ceiling <= 74.`,
      fix: 'Fix and re-enable every skipped/todo test.',
      count: skipCount,
      penalty: 26,
      samples: skipSamples.slice(0, 5),
    });
  }
  if (stubCount > 0) {
    ceilings.push({
      id: 'hygiene:prod-stub',
      ceiling: 65,
      dimension: 'hygiene',
      reason: `Production stub-port marker detected (${stubCount} occurrence(s))`,
      fix: 'Wire the real implementation behind the port or move the stub into test fixtures.',
      count: stubCount,
      binding: true,
      samples: stubSamples.slice(0, 5),
    });
    findings.push({
      id: 'hygiene:prod-stub',
      severity: 'critical',
      message: `${stubCount} production stub(s) trigger hard ceiling <= 65.`,
      fix: 'Replace prod stub markers with real adapters.',
      count: stubCount,
      penalty: 35,
      samples: stubSamples.slice(0, 5),
    });
  }
  return { ceilings, findings, skipCount, stubCount };
}

function collectFailingSignals(grade: GradeReport): { readonly total: number; readonly findings: DimensionFinding[] } {
  const failing = grade.signals
    .filter((s: SignalResult) => s.layer >= 1 && s.layer <= 4 && s.applicable && s.score < 1)
    .toSorted((a, b) => a.score - b.score || b.count - a.count || a.id.localeCompare(b.id));
  const findings: DimensionFinding[] = failing.slice(0, 8).map((s) => ({
    id: `hygiene:${s.id}`,
    severity: s.score < 0.5 ? 'high' : 'medium',
    message: `[${s.id}] ${s.title}: ${s.value}`,
    fix: s.fix,
    count: Math.max(1, s.count),
    penalty: round2((1 - s.score) * 25),
    samples: s.hits.slice(0, 3).map((h) => ({ file: h.file, line: h.line, detail: s.key })),
  }));
  return { total: failing.length, findings };
}

export function scoreHygiene(
  grade: GradeReport,
  jsSkipHits: readonly BenchHit[],
): { readonly dimension: DimensionScore; readonly ceilings: CeilingHit[] } {
  const layers1to4 = grade.layers.filter((l) => l.layer >= 1 && l.layer <= 4);
  const activeLayers = layers1to4.filter((l) => l.applicable > 0);
  const pack = buildHygieneCeilings(grade, jsSkipHits);
  const sigs = collectFailingSignals(grade);
  const findings = [...pack.findings, ...sigs.findings];

  if (activeLayers.length === 0 && pack.skipCount === 0 && pack.stubCount === 0) {
    return {
      dimension: {
        id: 'hygiene',
        label: 'Type, Lint & Dead-Code Hygiene',
        status: 'UNMEASURED',
        score: null,
        summary: 'No TypeScript/code-grader L1-L4 signals applicable',
        partner: {
          name: 'anti-stub-and-skip',
          value: '0 skipped/todo, 0 prod stubs',
          ok: true,
          detail: 'No TS sources present for Layers 1-4 static grading.',
        },
        findings,
        metrics: { activeLayers: 0, applicableSignals: 0, skippedTests: 0, prodStubs: 0 },
      },
      ceilings: pack.ceilings,
    };
  }

  const baseMean = activeLayers.length > 0
    ? activeLayers.reduce((acc, l) => acc + l.score, 0) / activeLayers.length
    : 100;
  let score = clamp100(baseMean);
  if (pack.skipCount > 0) score = Math.min(score, 74);
  if (pack.stubCount > 0) score = Math.min(score, 65);
  const lSummary = layers1to4.map((l) => `L${l.layer}=${l.applicable > 0 ? Math.round(l.score) : 'n/a'}`).join(' ');

  return {
    dimension: {
      id: 'hygiene',
      label: 'Type, Lint & Dead-Code Hygiene',
      status: 'MEASURED',
      score,
      summary: `code-grader ${lSummary} (${sigs.total} signal(s) below 100%)`,
      partner: {
        name: 'anti-stub-and-skip',
        value: `${pack.skipCount} skipped/todo, ${pack.stubCount} prod stub(s)`,
        ok: pack.skipCount === 0 && pack.stubCount === 0,
        detail: pack.skipCount === 0 && pack.stubCount === 0
          ? 'Zero skipped tests and zero prod stubs.'
          : 'Hard ceiling active until skipped tests and prod stubs reach zero.',
      },
      findings,
      metrics: {
        activeLayers: activeLayers.length,
        applicableSignals: layers1to4.reduce((n, l) => n + l.applicable, 0),
        failingSignals: sigs.total,
        skippedTests: pack.skipCount,
        prodStubs: pack.stubCount,
        layer1: layers1to4[0]?.score ?? 0,
        layer2: layers1to4[1]?.score ?? 0,
        layer3: layers1to4[2]?.score ?? 0,
        layer4: layers1to4[3]?.score ?? 0,
      },
    },
    ceilings: pack.ceilings,
  };
}
