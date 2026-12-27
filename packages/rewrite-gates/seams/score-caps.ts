// Static Seam X-Ray — reality score-cap engine.
// Enforces hard non-compensatory caps so high style/unit scores can never mask broken production seams:
//   - Zero scope / zero entrypoints & migrations / inconclusive seams -> INCONCLUSIVE (never green)
//   - Any P0 blocking seam red                                       -> capped at 59 / grade F / BLOCKED
//   - Reality category < 50                                          -> capped at 69 / grade D
//   - Any P1 seam red                                                -> capped at 79 / grade C
import type { SeamFinding, SeamReport } from './common.ts';

export type SeamGrade = 'A' | 'B' | 'C' | 'D' | 'F' | 'INCONCLUSIVE';
export type OverallSeamStatus = 'PASS' | 'WARN' | 'BLOCKED' | 'INCONCLUSIVE';

export interface SeamScopeCounts {
  readonly entrypoints?: number;
  readonly migrations?: number;
}

export interface ScoreCapInput {
  /** Base category scores on a 0..100 scale. */
  readonly categories: Readonly<Record<string, number>>;
  /** Optional explicit reality category score (defaults to `categories.reality`). */
  readonly realityScore?: number;
  /** Seam reports evaluated by the X-Ray gates. */
  readonly reports: readonly SeamReport[];
  /** Configured/discovered scope; zero entrypoints and zero migrations returns INCONCLUSIVE. */
  readonly scope?: SeamScopeCounts;
  /** Optional pre-computed raw composite score (defaults to arithmetic mean of categories). */
  readonly rawScore?: number;
}

export interface AppliedCap {
  readonly code: string;
  readonly cap: number;
  readonly maxGrade: SeamGrade;
  readonly reason: string;
}

export interface ScoreCapResult {
  readonly status: OverallSeamStatus;
  readonly ok: boolean;
  readonly rawScore: number;
  readonly score: number;
  readonly grade: SeamGrade;
  readonly appliedCaps: readonly AppliedCap[];
  readonly blockingFindings: readonly SeamFinding[];
  readonly p1Findings: readonly SeamFinding[];
  readonly inconclusiveReports: readonly string[];
  readonly summary: string;
}

const GRADE_RANK: Readonly<Record<SeamGrade, number>> = {
  A: 5,
  B: 4,
  C: 3,
  D: 2,
  F: 1,
  INCONCLUSIVE: 0,
};

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function gradeForScore(score: number): Exclude<SeamGrade, 'INCONCLUSIVE'> {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

function stricterGrade(a: SeamGrade, b: SeamGrade): SeamGrade {
  return GRADE_RANK[a] <= GRADE_RANK[b] ? a : b;
}

function computeRawScore(input: ScoreCapInput): number {
  if (input.rawScore !== undefined) return clampScore(input.rawScore);
  const values = Object.values(input.categories).filter((v) => Number.isFinite(v));
  if (values.length === 0) return 0;
  const total = values.reduce((acc, v) => acc + v, 0);
  return clampScore(total / values.length);
}

export function applyScoreCaps(input: ScoreCapInput): ScoreCapResult {
  const rawScore = computeRawScore(input);
  const blockingFindings: SeamFinding[] = [];
  const p1Findings: SeamFinding[] = [];
  const inconclusiveReports: string[] = [];

  for (const r of input.reports) {
    if (r.status === 'INCONCLUSIVE') inconclusiveReports.push(r.gate);
    for (const f of r.findings) {
      if (f.level === 'P0' && f.blocking) blockingFindings.push(f);
      else if (f.level === 'P1') p1Findings.push(f);
    }
  }

  const zeroScope =
    input.scope !== undefined && (input.scope.entrypoints ?? 0) === 0 && (input.scope.migrations ?? 0) === 0;
  const noReports = input.reports.length === 0;
  const hasBlockedReport = input.reports.some((r) => r.status === 'BLOCKED');

  // A real P0 blocking fault always blocks (never masked by inconclusive sibling gates).
  if (blockingFindings.length > 0 || hasBlockedReport) {
    const appliedCaps: AppliedCap[] = [
      {
        code: 'cap.p0-blocking',
        cap: 59,
        maxGrade: 'F',
        reason: `${blockingFindings.length} P0 blocking seam finding(s) cap score at 59 / F / BLOCKED`,
      },
    ];
    const realityScore = input.realityScore ?? input.categories['reality'];
    if (realityScore !== undefined && realityScore < 50) {
      appliedCaps.push({
        code: 'cap.reality-below-50',
        cap: 69,
        maxGrade: 'D',
        reason: `reality category score ${realityScore} < 50 caps score at 69 / D`,
      });
    }
    if (p1Findings.length > 0) {
      appliedCaps.push({
        code: 'cap.p1-red',
        cap: 79,
        maxGrade: 'C',
        reason: `${p1Findings.length} P1 seam finding(s) cap score at 79 / C`,
      });
    }
    const score = Math.min(rawScore, 59);
    const grade = stricterGrade(gradeForScore(score), 'F');
    return {
      status: 'BLOCKED',
      ok: false,
      rawScore,
      score,
      grade,
      appliedCaps,
      blockingFindings,
      p1Findings,
      inconclusiveReports,
      summary: `BLOCKED score=${score}/100 (raw=${rawScore}) grade=${grade}: ${blockingFindings.length} P0 blocking finding(s)`,
    };
  }

  // Zero scope, zero reports, or inconclusive seam checks never return green.
  if (zeroScope || noReports || inconclusiveReports.length > 0) {
    const reason = zeroScope
      ? 'zero entrypoints and zero migrations configured'
      : noReports
        ? 'no seam reports supplied'
        : `inconclusive seam report(s): ${inconclusiveReports.join(', ')}`;
    return {
      status: 'INCONCLUSIVE',
      ok: false,
      rawScore,
      score: rawScore,
      grade: 'INCONCLUSIVE',
      appliedCaps: [],
      blockingFindings,
      p1Findings,
      inconclusiveReports,
      summary: `INCONCLUSIVE score=${rawScore}/100: ${reason}`,
    };
  }

  const appliedCaps: AppliedCap[] = [];
  const realityScore = input.realityScore ?? input.categories['reality'];
  if (realityScore !== undefined && realityScore < 50) {
    appliedCaps.push({
      code: 'cap.reality-below-50',
      cap: 69,
      maxGrade: 'D',
      reason: `reality category score ${realityScore} < 50 caps score at 69 / D`,
    });
  }
  if (p1Findings.length > 0) {
    appliedCaps.push({
      code: 'cap.p1-red',
      cap: 79,
      maxGrade: 'C',
      reason: `${p1Findings.length} P1 seam finding(s) cap score at 79 / C`,
    });
  }

  let score = rawScore;
  let grade: SeamGrade = gradeForScore(rawScore);
  for (const c of appliedCaps) {
    score = Math.min(score, c.cap);
    grade = stricterGrade(gradeForScore(score), stricterGrade(grade, c.maxGrade));
  }

  const status: OverallSeamStatus = appliedCaps.length > 0 ? 'WARN' : 'PASS';
  return {
    status,
    ok: status === 'PASS',
    rawScore,
    score,
    grade,
    appliedCaps,
    blockingFindings,
    p1Findings,
    inconclusiveReports,
    summary:
      appliedCaps.length === 0
        ? `PASS score=${score}/100 grade=${grade}`
        : `${status} score=${score}/100 (raw=${rawScore}) grade=${grade}: ${appliedCaps.map((c) => c.code).join(', ')}`,
  };
}
