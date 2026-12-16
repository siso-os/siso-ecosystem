// Compare paired observations here. The CLI also checks the evidence for each claimed gain.
import { median, separation } from './stats.ts';

export type Promotion = typeof DEFAULT_PROMOTION;
export const DEFAULT_PROMOTION = { minRuns: 5, minSpeedup: 1.5, minTokenCutPct: 30, minKillRateDelta: 0, maxFalsePositives: 0 };

export interface PlantedRun { readonly code: number; readonly output: string }
export type PlantedClass = 'caught' | 'missed' | 'wrong-failure' | 'infra';

/** Exit codes that say the command could not be measured: timeout 124, not executable 126, not found 127, killed >= 128. */
const isInfra = (code: number): boolean => code === 124 || code === 126 || code === 127 || code >= 128;

/** Only exit 1 with captured output matching the expected assertion can count as a catch. */
export function classifyPlanted(run: PlantedRun, expect?: RegExp): PlantedClass {
  if (isInfra(run.code)) return 'infra';
  if (run.code === 0) return 'missed';
  return run.code === 1 && run.output.trim() && (!expect || expect.test(run.output)) ? 'caught' : 'wrong-failure';
}

export type Verdict = 'PROMOTE' | 'KEEP-IN-RADAR' | 'REJECT' | 'INVALID';

export interface JudgeInput {
  readonly baselineMs: readonly number[]; readonly candidateMs: readonly number[];
  readonly baselineCodes: readonly number[]; readonly candidateCodes: readonly number[];
  readonly baselineTokens?: number | undefined; readonly candidateTokens?: number | undefined;
  readonly baselineKillRate?: number | undefined; readonly candidateKillRate?: number | undefined;
  readonly falsePositives?: number | undefined;
  readonly planted?: readonly PlantedRun[] | undefined;
  readonly plantedExpect?: RegExp | undefined;
  readonly promotion?: Partial<Promotion> | undefined;
}

const round = (n: number, d = 3): number | null => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

export function judge(input: JudgeInput) {
  const p: Promotion = { ...DEFAULT_PROMOTION, ...input.promotion };
  const runs = input.candidateCodes.length;
  const sep = separation(input.baselineMs, input.candidateMs);
  const cleanRuns = input.candidateCodes.filter((c) => c === 0).length;
  const bMed = median(input.baselineMs);
  const cMed = median(input.candidateMs);
  const speedup = cMed > 0 ? bMed / cMed : Number.NaN;
  const finite = (x: number | undefined): x is number => typeof x === 'number' && Number.isFinite(x);
  const tokenCutPct = finite(input.baselineTokens) && finite(input.candidateTokens) && input.baselineTokens > 0 ? ((input.baselineTokens - input.candidateTokens) / input.baselineTokens) * 100 : null;
  const killRateDelta = finite(input.baselineKillRate) && finite(input.candidateKillRate) ? input.candidateKillRate - input.baselineKillRate : null;
  const gain = {
    speed: sep.separated && speedup >= p.minSpeedup,
    tokenCut: tokenCutPct !== null && tokenCutPct >= p.minTokenCutPct,
    killRate: killRateDelta !== null && killRateDelta > p.minKillRateDelta,
  };
  const classes = (input.planted ?? []).map((r) => classifyPlanted(r, input.plantedExpect));
  const planted = input.planted ? ({ caught: 0, missed: 0, 'wrong-failure': 0, infra: 0 } satisfies Record<PlantedClass, number>) : null;
  if (planted) for (const c of classes) planted[c]++;
  const falsePositives = input.falsePositives ?? 0;

  const out = (verdict: Verdict, ...reasons: string[]) => ({
    verdict, reasons, separation: sep, gain, criteria: p,
    metrics: { speedup: round(speedup), baselineMedianMs: round(bMed, 2), candidateMedianMs: round(cMed, 2), tokenCutPct: tokenCutPct === null ? null : round(tokenCutPct, 2), killRateDelta: killRateDelta === null ? null : round(killRateDelta, 4), falsePositives, planted, cleanRuns, runs },
  });

  if (runs < p.minRuns || input.baselineCodes.length !== runs || input.baselineMs.length !== runs || input.candidateMs.length !== runs)
    return out('INVALID', `need matching times and exits for at least ${p.minRuns} runs per arm. Got ${runs} candidate exits and ${input.baselineCodes.length} baseline exits`);
  if (input.baselineCodes.some(c => c !== 0)) return out('INVALID', `baseline is not clean (exit codes ${input.baselineCodes.join(',')}). Fix the baseline before comparing.`);
  if (input.candidateCodes.some(isInfra) || planted?.infra) return out('INVALID', 'candidate or planted command unavailable, timed out or killed (exit 124, 126, 127 or a signal)');
  if (cleanRuns === 0) return out('REJECT', 'candidate failed every run (exit codes ' + input.candidateCodes.join(',') + ')');
  if (cleanRuns < runs) return out('REJECT', `candidate flaked: ${cleanRuns}/${runs} runs exited 0`);
  if (planted && (planted.caught !== runs || classes.length !== runs)) return out('REJECT', `planted bug caught on ${planted.caught}/${runs} runs, ${planted['wrong-failure']} unrelated failures`);
  if (!Number.isSafeInteger(falsePositives) || falsePositives < 0) return out('INVALID', `expected a non-negative integer for the false positive count, got ${falsePositives}`);
  if (falsePositives > p.maxFalsePositives) return out('REJECT', `${falsePositives} false positive(s); allowed ${p.maxFalsePositives}`);
  const reasons: string[] = [];
  if (gain.speed || gain.tokenCut || gain.killRate) {
    if (gain.speed) reasons.push(`speed: ${round(speedup, 2)}x median ratio >= ${p.minSpeedup}x and max(candidate) ${round(sep.maxCandidateMs, 2)} ms < min(baseline) ${round(sep.minBaselineMs, 2)} ms, exact permutation p = 1/${Math.round(1 / sep.pFloor)}`);
    if (gain.tokenCut) reasons.push(`token cut ${round(tokenCutPct ?? 0, 1)}% >= ${p.minTokenCutPct}%`);
    if (gain.killRate) reasons.push(`kill-rate delta ${round(killRateDelta ?? 0, 3)} > ${p.minKillRateDelta}`);
    reasons.push(`${cleanRuns}/${runs} candidate runs clean, ${falsePositives} false positive(s)${planted ? `, planted bug caught on ${planted.caught}/${classes.length}` : ''}`);
    return out('PROMOTE', ...reasons);
  }
  const slower = sep.minBaselineMs > 0 && Math.min(...input.candidateMs) > Math.max(...input.baselineMs);
  if (slower) return out('REJECT', `candidate is slower on every run (${round(speedup, 2)}x median) with no token or kill-rate gain`);
  if (!sep.separated) reasons.push(`not separated from the baseline: max(candidate) ${round(sep.maxCandidateMs, 2)} ms >= min(baseline) ${round(sep.minBaselineMs, 2)} ms, so the difference is inside the noise (median ratio ${round(speedup, 2)}x)`);
  else reasons.push(`separated but below the bar: ${round(speedup, 2)}x < ${p.minSpeedup}x`);
  return out('KEEP-IN-RADAR', ...reasons);
}

export type SpikeVerdict = 'SPIKE-PASS' | 'REJECT' | 'INVALID';
export interface SpikeJudgeInput {
  readonly controlRuns: readonly PlantedRun[];
  readonly plantedRuns?: readonly PlantedRun[] | undefined;
  readonly expect?: RegExp | undefined;
  readonly plantedExpect?: RegExp | undefined;
  readonly minRuns?: number | undefined;
}

/** Track-1 spike judge for 0-to-1 OSS tools: clean control + real fault catch (or verified work), no 5x5 timing wall. */
export function judgeSpike(input: SpikeJudgeInput): {
  readonly verdict: SpikeVerdict;
  readonly reasons: readonly string[];
  readonly metrics: { readonly controlsClean: number; readonly controlsTotal: number; readonly plantedCaught: number; readonly plantedTotal: number };
} {
  const minRuns = input.minRuns ?? 1;
  const controlsTotal = input.controlRuns.length;
  const plantedTotal = input.plantedRuns?.length ?? 0;
  const controlsClean = input.controlRuns.filter((r) => r.code === 0 && (!input.expect || input.expect.test(r.output))).length;
  const plantedClasses = (input.plantedRuns ?? []).map((r) => classifyPlanted(r, input.plantedExpect));
  const plantedCaught = plantedClasses.filter((c) => c === 'caught').length;
  const metrics = { controlsClean, controlsTotal, plantedCaught, plantedTotal };
  if (controlsTotal < minRuns) return { verdict: 'INVALID', reasons: [`need at least ${minRuns} control run(s); got ${controlsTotal}`], metrics };
  if (input.controlRuns.some((r) => isInfra(r.code)) || plantedClasses.includes('infra')) {
    return { verdict: 'INVALID', reasons: ['spike tool unavailable, timed out or killed (exit 124/126/127/signal)'], metrics };
  }
  if (controlsClean !== controlsTotal) {
    return { verdict: 'REJECT', reasons: [`control passed ${controlsClean}/${controlsTotal} run(s)`], metrics };
  }
  if (plantedTotal > 0 && plantedCaught !== plantedTotal) {
    return { verdict: 'REJECT', reasons: [`planted fault caught on ${plantedCaught}/${plantedTotal} run(s)`], metrics };
  }
  if (plantedTotal > 0) {
    const reason = `spike passed: ${controlsClean}/${controlsTotal} clean control(s), ${plantedCaught}/${plantedTotal} planted fault(s) caught`;
    return { verdict: 'SPIKE-PASS', reasons: [reason], metrics };
  }
  return { verdict: 'SPIKE-PASS', reasons: [`spike passed: ${controlsClean}/${controlsTotal} live control run(s) verified`], metrics };
}
