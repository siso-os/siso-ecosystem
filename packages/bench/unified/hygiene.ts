// SPDX-License-Identifier: MIT
// Hygiene dimension: wraps code-grader Layers 1-4 static signals and enforces skipped-test (<=74) and prod-stub (<=65) ceilings.
import { CAPS, SIGNALS, type GradeReport, type SignalResult } from '../../code-grader/index.ts';
import { clamp100, mkCeiling, mkDim, mkFinding, mkHit, mkPartner, round2 } from './types.ts';
import type { BenchHit, CeilingHit, DimensionFinding, DimensionScore } from './types.ts';

export const SIGNALS_L1_TO_4 = SIGNALS.filter((s) => s.layer >= 1 && s.layer <= 4);
export const CAPS_UNIFIED = CAPS.filter((c) => c.id === 'injection-or-secret' || c.id === 'prod-stub' || c.id === 'skipped-test');

const HYGIENE_LABEL = 'Type, Lint & Dead-Code Hygiene';
const FIX_SKIP_CEIL = 'Remove .skip/.todo/{ skip: true } and make the test pass, or delete obsolete tests.';
const FIX_SKIP_FIND = 'Fix and re-enable every skipped/todo test.';
const FIX_STUB_CEIL = 'Wire the real implementation behind the port or move the stub into test fixtures.';
const FIX_STUB_FIND = 'Replace prod stub markers with real adapters.';
const PARTNER_OK_MSG = 'Zero skipped tests and zero prod stubs.';
const PARTNER_BAD_MSG = 'Hard ceiling active until skipped tests and prod stubs reach zero.';

interface HygienePack {
  readonly ceilings: CeilingHit[];
  readonly findings: DimensionFinding[];
  readonly skipCount: number;
  readonly stubCount: number;
}

function buildHygieneCeilings(grade: GradeReport, jsSkipHits: readonly BenchHit[]): HygienePack {
  const ceilings: CeilingHit[] = [];
  const findings: DimensionFinding[] = [];
  const capSkip = grade.caps.find((c) => c.id === 'skipped-test');
  const skipSamples = [...(capSkip?.hits ?? []).map((h) => mkHit(h.file, h.line, 'skipped/todo test')), ...jsSkipHits];
  const skipCount = (capSkip?.count ?? 0) + jsSkipHits.length;
  const capStub = grade.caps.find((c) => c.id === 'prod-stub');
  const stubCount = capStub?.count ?? 0;
  const stubSamples = (capStub?.hits ?? []).map((h) => mkHit(h.file, h.line, 'production stub marker'));

  if (skipCount > 0) {
    const samples = skipSamples.slice(0, 5);
    const reason = `Skipped or todo test detected (${skipCount} occurrence(s))`;
    const msg = `${skipCount} skipped/todo test(s) trigger hard ceiling <= 74.`;
    ceilings.push(mkCeiling('hygiene:skipped-test', 74, 'hygiene', reason, FIX_SKIP_CEIL, skipCount, samples));
    findings.push(mkFinding('hygiene:skipped-test', 'critical', msg, FIX_SKIP_FIND, skipCount, 26, samples));
  }
  if (stubCount > 0) {
    const samples = stubSamples.slice(0, 5);
    const reason = `Production stub-port marker detected (${stubCount} occurrence(s))`;
    const msg = `${stubCount} production stub(s) trigger hard ceiling <= 65.`;
    ceilings.push(mkCeiling('hygiene:prod-stub', 65, 'hygiene', reason, FIX_STUB_CEIL, stubCount, samples));
    findings.push(mkFinding('hygiene:prod-stub', 'critical', msg, FIX_STUB_FIND, stubCount, 35, samples));
  }
  return { ceilings, findings, skipCount, stubCount };
}

function collectFailingSignals(grade: GradeReport): { readonly total: number; readonly findings: DimensionFinding[] } {
  const failing = grade.signals
    .filter((s: SignalResult) => s.layer >= 1 && s.layer <= 4 && s.applicable && s.score < 1)
    .toSorted((a, b) => a.score - b.score || b.count - a.count || a.id.localeCompare(b.id));
  const findings = failing.slice(0, 8).map((s) => {
    const hits = s.hits.slice(0, 3).map((h) => mkHit(h.file, h.line, s.key));
    const sev = s.score < 0.5 ? 'high' : 'medium';
    const pen = round2((1 - s.score) * 25);
    return mkFinding(`hygiene:${s.id}`, sev, `[${s.id}] ${s.title}: ${s.value}`, s.fix, Math.max(1, s.count), pen, hits);
  });
  return { total: failing.length, findings };
}

export function scoreHygiene(grade: GradeReport, jsSkipHits: readonly BenchHit[]): { readonly dimension: DimensionScore; readonly ceilings: CeilingHit[] } {
  const layers1to4 = grade.layers.filter((l) => l.layer >= 1 && l.layer <= 4);
  const activeLayers = layers1to4.filter((l) => l.applicable > 0);
  const pack = buildHygieneCeilings(grade, jsSkipHits);
  const sigs = collectFailingSignals(grade);
  const findings = [...pack.findings, ...sigs.findings];

  if (activeLayers.length === 0 && pack.skipCount === 0 && pack.stubCount === 0) {
    const partner = mkPartner('anti-stub-and-skip', '0 skipped/todo, 0 prod stubs', true, 'No TS sources present for Layers 1-4 static grading.');
    const emptyMetrics = { activeLayers: 0, applicableSignals: 0, skippedTests: 0, prodStubs: 0 };
    return {
      dimension: mkDim('hygiene', HYGIENE_LABEL, 'UNMEASURED', null, 'No TypeScript/code-grader L1-L4 signals applicable', partner, findings, emptyMetrics),
      ceilings: pack.ceilings,
    };
  }

  const baseMean = activeLayers.length > 0 ? activeLayers.reduce((acc, l) => acc + l.score, 0) / activeLayers.length : 100;
  let score = clamp100(baseMean);
  if (pack.skipCount > 0) score = Math.min(score, 74);
  if (pack.stubCount > 0) score = Math.min(score, 65);
  const lSummary = layers1to4.map((l) => `L${l.layer}=${l.applicable > 0 ? Math.round(l.score) : 'n/a'}`).join(' ');
  const ok = pack.skipCount === 0 && pack.stubCount === 0;
  const partnerVal = `${pack.skipCount} skipped/todo, ${pack.stubCount} prod stub(s)`;
  const partner = mkPartner('anti-stub-and-skip', partnerVal, ok, ok ? PARTNER_OK_MSG : PARTNER_BAD_MSG);
  const metrics = {
    activeLayers: activeLayers.length,
    applicableSignals: layers1to4.reduce((n, l) => n + l.applicable, 0),
    failingSignals: sigs.total,
    skippedTests: pack.skipCount,
    prodStubs: pack.stubCount,
    layer1: layers1to4[0]?.score ?? 0,
    layer2: layers1to4[1]?.score ?? 0,
    layer3: layers1to4[2]?.score ?? 0,
    layer4: layers1to4[3]?.score ?? 0,
  };
  const summary = `code-grader ${lSummary} (${sigs.total} signal(s) below 100%)`;
  return { dimension: mkDim('hygiene', HYGIENE_LABEL, 'MEASURED', score, summary, partner, findings, metrics), ceilings: pack.ceilings };
}
