// k-Monotone Deflation & Empirical Skill/Rule Evolution Gate (`siso-evolve`):
// Admits a candidate change ONLY if quality never regresses (passRate >= base, mutantKills >= base)
// AND the candidate either shrinks complexity (lines < base) or speeds up execution by >=5%.
export interface EvalMetrics {
  readonly id: string;
  readonly passRate: number;
  readonly mutantKills: number;
  readonly lines: number;
  readonly latencyMs: number;
}

export interface EvolutionDecision {
  readonly candidateId: string;
  readonly admitted: boolean;
  readonly reason: string;
  readonly deltaLines: number;
  readonly latencyRatio: number;
}

export function evaluateEvolutionCandidate(baseline: EvalMetrics, candidate: EvalMetrics): EvolutionDecision {
  const deltaLines = candidate.lines - baseline.lines;
  const latencyRatio = baseline.latencyMs > 0 ? Number((candidate.latencyMs / baseline.latencyMs).toFixed(4)) : 1;

  if (candidate.passRate < baseline.passRate) {
    return {
      candidateId: candidate.id,
      admitted: false,
      reason: `REJECT_PASS_REGRESSION: ${candidate.passRate} < ${baseline.passRate}`,
      deltaLines,
      latencyRatio,
    };
  }
  if (candidate.mutantKills < baseline.mutantKills) {
    return {
      candidateId: candidate.id,
      admitted: false,
      reason: `REJECT_MUTANT_REGRESSION: ${candidate.mutantKills} < ${baseline.mutantKills}`,
      deltaLines,
      latencyRatio,
    };
  }
  const improvedQuality = candidate.passRate > baseline.passRate || candidate.mutantKills > baseline.mutantKills;
  const deflatedLines = candidate.lines < baseline.lines;
  const spedUp = latencyRatio <= 0.95;

  if (improvedQuality && candidate.lines <= baseline.lines) {
    return { candidateId: candidate.id, admitted: true, reason: 'ADMIT_STRONGER_AND_LEANER', deltaLines, latencyRatio };
  }
  if (deflatedLines && latencyRatio <= 1.05) {
    return { candidateId: candidate.id, admitted: true, reason: 'ADMIT_MONOTONE_DEFLATION', deltaLines, latencyRatio };
  }
  if (spedUp && candidate.lines <= baseline.lines) {
    return { candidateId: candidate.id, admitted: true, reason: 'ADMIT_FASTER_NO_BLOAT', deltaLines, latencyRatio };
  }
  return {
    candidateId: candidate.id,
    admitted: false,
    reason: `REJECT_BLOAT_OR_NO_GAIN: deltaLines=${deltaLines}, latencyRatio=${latencyRatio}`,
    deltaLines,
    latencyRatio,
  };
}

export function selectBestCandidate(baseline: EvalMetrics, candidates: readonly EvalMetrics[]): EvolutionDecision | null {
  const admitted = candidates
    .map((c) => ({ c, d: evaluateEvolutionCandidate(baseline, c) }))
    .filter((x) => x.d.admitted)
    .toSorted(
      (a, b) =>
        b.c.mutantKills - a.c.mutantKills ||
        b.c.passRate - a.c.passRate ||
        a.c.lines - b.c.lines ||
        a.c.latencyMs - b.c.latencyMs,
    );
  return admitted[0]?.d ?? null;
}
