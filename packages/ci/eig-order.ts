// EIG/ms fail-fast test and CI step ordering: ranks high-failure-rate, recently-touched, fast checks first
// so red runs surface failures in seconds while green runs execute the exact same set at zero extra cost.

export interface EigCandidate {
  readonly id: string;
  readonly durationMs: number;
  readonly failures?: number;
  readonly runs?: number;
  readonly touchedFiles?: readonly string[];
}

export interface EigOrderOptions {
  /** Laplace prior pseudo-failures (default 1). */
  readonly alpha?: number;
  /** Laplace prior pseudo-passes (default 10). */
  readonly beta?: number;
  /** Changed repo-relative file paths for locality boost. */
  readonly changedFiles?: readonly string[];
  /** Multiplicative boost when a candidate covers or siblings a changed file (default 4). */
  readonly changedBoost?: number;
  /** Minimum duration floor in ms to prevent division by zero (default 1). */
  readonly minDurationMs?: number;
}

export interface EigScoredCandidate {
  readonly id: string;
  readonly durationMs: number;
  readonly failureRate: number;
  readonly changedBoostApplied: number;
  readonly eigPerMs: number;
}

export interface EigReplayCase {
  readonly name: string;
  readonly failingIds: readonly string[];
  readonly changedFiles?: readonly string[];
}

export interface EigReplayCaseMetrics {
  readonly name: string;
  readonly isRed: boolean;
  readonly baselineMs: number;
  readonly eigMs: number;
  readonly savedMs: number;
  readonly missedFailures: number;
}

export interface EigReplayBenchmark {
  readonly totalCases: number;
  readonly redCases: number;
  readonly greenCases: number;
  readonly baselineRedTotalMs: number;
  readonly eigRedTotalMs: number;
  readonly redSavingsPct: number;
  readonly baselineGreenTotalMs: number;
  readonly eigGreenTotalMs: number;
  readonly greenOverheadMs: number;
  readonly missedFailures: number;
  readonly cases: readonly EigReplayCaseMetrics[];
}

const DEFAULT_ALPHA = 1;
const DEFAULT_BETA = 10;
const DEFAULT_CHANGED_BOOST = 4;
const DEFAULT_MIN_DURATION_MS = 1;

const normalizePath = (raw: string): string => raw.replaceAll('\\', '/').replace(/^\.\//, '');

function pathStem(filePath: string): string {
  const norm = normalizePath(filePath);
  return norm.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, '').replace(/\.[cm]?[jt]sx?$/, '');
}

function parentDir(filePath: string): string {
  const norm = normalizePath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

/** Laplace-smoothed failure probability: (failures + alpha) / (runs + alpha + beta). */
export function laplaceFailureRate(
  failures: number,
  runs: number,
  alpha = DEFAULT_ALPHA,
  beta = DEFAULT_BETA,
): number {
  const safeFailures = Number.isFinite(failures) && failures > 0 ? failures : 0;
  const safeRuns = Number.isFinite(runs) && runs > safeFailures ? runs : safeFailures;
  const safeAlpha = Number.isFinite(alpha) && alpha > 0 ? alpha : DEFAULT_ALPHA;
  const safeBeta = Number.isFinite(beta) && beta > 0 ? beta : DEFAULT_BETA;
  return (safeFailures + safeAlpha) / (safeRuns + safeAlpha + safeBeta);
}

/** Returns true when a candidate directly references, stems, or shares a directory with any changed file. */
export function matchesChangedFiles(candidate: EigCandidate, changedFiles: readonly string[]): boolean {
  if (changedFiles.length === 0) return false;
  const normalizedChanged = new Set<string>();
  const changedStems = new Set<string>();
  const changedDirs = new Set<string>();
  for (const raw of changedFiles) {
    const norm = normalizePath(raw);
    if (!norm) continue;
    normalizedChanged.add(norm);
    changedStems.add(pathStem(norm));
    const dir = parentDir(norm);
    if (dir) changedDirs.add(dir);
  }
  const candNorm = normalizePath(candidate.id);
  if (normalizedChanged.has(candNorm) || changedStems.has(pathStem(candNorm))) return true;
  const candDir = parentDir(candNorm);
  if (candDir && changedDirs.has(candDir)) return true;
  for (const touched of candidate.touchedFiles ?? []) {
    const tNorm = normalizePath(touched);
    if (normalizedChanged.has(tNorm) || changedStems.has(pathStem(tNorm))) return true;
  }
  return false;
}

/** Compute EIG/ms scores and return candidates sorted highest EIG/ms first with deterministic tie-breaking. */
export function scoreEigCandidates(
  candidates: readonly EigCandidate[],
  opts: EigOrderOptions = {},
): readonly EigScoredCandidate[] {
  const alpha = opts.alpha ?? DEFAULT_ALPHA;
  const beta = opts.beta ?? DEFAULT_BETA;
  const changedFiles = opts.changedFiles ?? [];
  const boost = opts.changedBoost !== undefined && opts.changedBoost >= 1 ? opts.changedBoost : DEFAULT_CHANGED_BOOST;
  const minDuration = opts.minDurationMs !== undefined && opts.minDurationMs > 0 ? opts.minDurationMs : DEFAULT_MIN_DURATION_MS;

  const scored: EigScoredCandidate[] = candidates.map((c) => {
    const rawMs = Number.isFinite(c.durationMs) && c.durationMs > 0 ? c.durationMs : minDuration;
    const effectiveMs = Math.max(minDuration, rawMs);
    const failureRate = laplaceFailureRate(c.failures ?? 0, c.runs ?? 0, alpha, beta);
    const changedBoostApplied = matchesChangedFiles(c, changedFiles) ? boost : 1;
    const eigPerMs = (failureRate * changedBoostApplied) / effectiveMs;
    return { id: c.id, durationMs: effectiveMs, failureRate, changedBoostApplied, eigPerMs };
  });

  return scored.toSorted(
    (a, b) =>
      (b.eigPerMs - a.eigPerMs)
      || (a.durationMs - b.durationMs)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Order any list of candidates by descending EIG/ms without dropping or duplicating entries. */
export function orderByEig<T extends EigCandidate>(
  candidates: readonly T[],
  opts: EigOrderOptions = {},
): readonly T[] {
  if (candidates.length <= 1) return [...candidates];
  const buckets = new Map<string, T[]>();
  for (const c of candidates) {
    const list = buckets.get(c.id);
    if (list) list.push(c);
    else buckets.set(c.id, [c]);
  }
  const scored = scoreEigCandidates(candidates, opts);
  const ordered: T[] = [];
  for (const s of scored) {
    const list = buckets.get(s.id);
    const next = list?.shift();
    if (next !== undefined) ordered.push(next);
  }
  return ordered;
}

function simulateSerialTime(
  order: readonly EigCandidate[],
  failingSet: ReadonlySet<string>,
  stopOnFirstRed: boolean,
): { readonly elapsedMs: number; readonly detected: boolean } {
  let elapsedMs = 0;
  for (const item of order) {
    elapsedMs += Math.max(1, item.durationMs);
    if (failingSet.has(item.id)) {
      if (stopOnFirstRed) return { elapsedMs, detected: true };
    }
  }
  const detected = failingSet.size > 0 && order.some((item) => failingSet.has(item.id));
  return { elapsedMs, detected };
}

/**
 * Deterministic replay benchmark comparing baseline order (running full suite or waiting for baseline first red)
 * against EIG/ms fail-fast ordering across red and green historical runs.
 */
export function benchmarkEigReplay(
  candidates: readonly EigCandidate[],
  replayCases: readonly EigReplayCase[],
  opts: Omit<EigOrderOptions, 'changedFiles'> & { readonly baselineStopOnFirstRed?: boolean } = {},
): EigReplayBenchmark {
  const baselineStop = opts.baselineStopOnFirstRed ?? false;
  const results: EigReplayCaseMetrics[] = [];
  let baselineRedTotalMs = 0;
  let eigRedTotalMs = 0;
  let baselineGreenTotalMs = 0;
  let eigGreenTotalMs = 0;
  let redCases = 0;
  let greenCases = 0;
  let missedFailures = 0;

  for (const rc of replayCases) {
    const failingSet = new Set(rc.failingIds);
    const isRed = failingSet.size > 0;
    const eigOrder = orderByEig(candidates, { ...opts, changedFiles: rc.changedFiles ?? [] });
    const baseSim = simulateSerialTime(candidates, failingSet, baselineStop);
    const eigSim = simulateSerialTime(eigOrder, failingSet, true);
    const missed = isRed && !eigSim.detected ? 1 : 0;
    missedFailures += missed;

    if (isRed) {
      redCases++;
      baselineRedTotalMs += baseSim.elapsedMs;
      eigRedTotalMs += eigSim.elapsedMs;
    } else {
      greenCases++;
      baselineGreenTotalMs += baseSim.elapsedMs;
      eigGreenTotalMs += eigSim.elapsedMs;
    }

    results.push({
      name: rc.name,
      isRed,
      baselineMs: baseSim.elapsedMs,
      eigMs: eigSim.elapsedMs,
      savedMs: baseSim.elapsedMs - eigSim.elapsedMs,
      missedFailures: missed,
    });
  }

  const redSavingsPct = baselineRedTotalMs > 0
    ? Number((((baselineRedTotalMs - eigRedTotalMs) / baselineRedTotalMs) * 100).toFixed(2))
    : 0;
  const greenOverheadMs = eigGreenTotalMs - baselineGreenTotalMs;

  return {
    totalCases: replayCases.length,
    redCases,
    greenCases,
    baselineRedTotalMs,
    eigRedTotalMs,
    redSavingsPct,
    baselineGreenTotalMs,
    eigGreenTotalMs,
    greenOverheadMs,
    missedFailures,
    cases: results,
  };
}
