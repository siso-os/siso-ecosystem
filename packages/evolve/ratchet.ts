// The unforgeable Keep-or-Revert ratchet. A candidate is KEPT only when, in this order:
//   1. it touches no forbidden path (oracle/bench files, mutants, invariants, locks, the scoreboard) and is no known dead end;
//   2. the oracle passes twice in a row with >= minTests tests, zero skips and >= requiredMutantKills;
//   3. the median of 3 benchmark runs beats currentBest by >= minGainPct (or reaches the physical floor);
//   4. the median does not beat the physical floor (a measurement better than physics is a lying benchmark).
// KEEP ratchets currentBest (never backward) and emits a siso.improvement/1 record; REVERT emits a tombstone.
import { achievedMultiplier, gainPct, isBetter, metricDomain, validSample } from './goals.ts';
import type { Goal } from './goals.ts';
import { matchesAny } from './glob.ts';
import { findTombstone, hypothesisSignature, TOMBSTONE_SCHEMA } from './tombstones.ts';
import type { Tombstone } from './tombstones.ts';
import { defaultRunners } from './runners.ts';
import type { OracleResult, Runners } from './runners.ts';

export type VerdictKind = 'KEEP' | 'PASS' | 'REVERT' | 'REJECT_CHEAT' | 'REJECT_ORACLE' | 'REJECT_TOMBSTONE';

export interface ImprovementRecord {
  readonly schema: 'siso.improvement/1';
  readonly timestamp: string;
  readonly owner: string;
  readonly status: 'verified';
  readonly goalId: string;
  readonly metric: string;
  readonly unit: string;
  readonly before: number;
  readonly after: number;
  readonly netDeltaPct: number;
  readonly multiplier: number | null;
  readonly gainPct: number;
  readonly absoluteDelta: number;
  readonly atFloor: boolean;
  readonly hypothesisId: string;
  readonly summary: string;
  readonly samples: readonly number[];
}

export interface Verdict {
  readonly verdict: VerdictKind;
  readonly reason: string;
  readonly goal: Goal;
  readonly hypothesisId: string;
  readonly signature: string;
  readonly median: number | null;
  readonly samples: readonly number[];
  readonly oracleRuns: readonly OracleResult[];
  readonly improvement: ImprovementRecord | null;
  readonly tombstone: Tombstone | null;
}

export interface Candidate {
  readonly goal: Goal;
  readonly candidateDiffFiles: readonly string[];
  readonly hypothesisId: string;
  readonly hypothesisSummary: string;
  readonly tombstones: readonly Tombstone[];
  readonly owner?: string;
  readonly goalsFile?: string;
}

export const ORACLE_RUNS = 2;
export const BENCH_RUNS = 3;

/** Paths no candidate may touch unless the goal's allowPathGlobs names them explicitly. */
export const BUILTIN_FORBIDDEN: readonly string[] = [
  '**/mutants.json', '**/INVARIANTS.json', '**/specs/LOCK.sha256', '**/*.lock.json', '**/IMPOSSIBLE-GOALS.json',
  '**/IMPROVEMENT-LOG.jsonl', '**/EVOLVE-TOMBSTONES.jsonl', '**/*.test.ts', '**/*.test.mjs', '**/*.test.js', '**/fixtures/**',
];

const FILE_ARG = /\.(?:[cm]?[jt]s|json|jsonl|sha256)$/;
const norm = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '');

/** Every path the candidate may not touch: built-ins + the goal's globs + any file named by oracleCmd or benchCmd. */
export function forbiddenGlobs(g: Goal, goalsFile?: string): string[] {
  const named = [...g.oracleCmd, ...g.benchCmd].filter((a) => !a.startsWith('-') && FILE_ARG.test(a)).map(norm);
  return [...BUILTIN_FORBIDDEN, ...g.antiCheatChecks.forbidPathGlobs, ...named, ...(goalsFile ? [norm(goalsFile)] : [])];
}

/** The first forbidden path the candidate touches, or null. Explicit allowPathGlobs win over built-ins. */
export function cheatPath(g: Goal, files: readonly string[], goalsFile?: string): string | null {
  const forbid = forbiddenGlobs(g, goalsFile);
  for (const raw of files) {
    const f = norm(raw);
    if (f.split('/').includes('..')) return f;
    if (matchesAny(f, g.antiCheatChecks.allowPathGlobs)) continue;
    if (matchesAny(f, forbid)) return f;
  }
  return null;
}

/** Why an oracle run is not an honest green, or null when it is. */
export function oracleDefect(g: Goal, r: OracleResult): string | null {
  const ac = g.antiCheatChecks;
  if (!r.ok) return `oracle failed (${r.detail})`;
  if (r.tests < ac.minTests) return `oracle ran ${r.tests} tests, needs >= ${ac.minTests}`;
  if (r.fail > 0) return `oracle reports ${r.fail} failing tests`;
  if (ac.zeroSkips && r.skipped > 0) return `oracle reports ${r.skipped} skipped/todo/cancelled tests (zeroSkips)`;
  if (ac.requiredMutantKills > 0 && (r.mutantKills ?? -1) < ac.requiredMutantKills) {
    return `oracle killed ${r.mutantKills ?? 'no reported'} mutants, needs >= ${ac.requiredMutantKills}`;
  }
  return null;
}

export function median(xs: readonly number[]): number {
  const s = xs.toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const hi = s[mid] ?? Number.NaN;
  const lo = s[mid - 1] ?? Number.NaN;
  return s.length % 2 === 1 ? hi : (lo + hi) / 2;
}

const round = (n: number, d = 4): number => Number(n.toFixed(d));

/** Runs the full Keep-or-Revert protocol. Runners are injected (deterministic tests); the default spawns real argv. */
export function evaluateCandidate(c: Candidate, runners: Runners = defaultRunners(), now: () => Date = () => new Date()): Verdict {
  const g = c.goal;
  const signature = hypothesisSignature(c.hypothesisSummary);
  const oracleRuns: OracleResult[] = [];
  const samples: number[] = [];
  const base = { goal: g, hypothesisId: c.hypothesisId, signature, oracleRuns, samples, improvement: null, tombstone: null };
  const out = (verdict: VerdictKind, reason: string, med: number | null = null): Verdict => ({ ...base, verdict, reason, median: med });

  const cheat = cheatPath(g, c.candidateDiffFiles, c.goalsFile);
  if (cheat !== null) return out('REJECT_CHEAT', `candidate touches forbidden path ${cheat}: the oracle, bench and scoreboard are read-only`);
  if (c.candidateDiffFiles.length === 0) return out('REJECT_CHEAT', 'candidate declares no changed files');
  const dead = findTombstone(c.tombstones, g.id, c.hypothesisId, signature);
  if (dead) return out('REJECT_TOMBSTONE', `hypothesis matches tombstone ${dead.hypothesisId} (${dead.reason})`);

  for (let i = 0; i < ORACLE_RUNS; i++) {
    const r = runners.oracle(g.oracleCmd);
    oracleRuns.push(r);
    const defect = oracleDefect(g, r);
    if (defect) return out('REJECT_ORACLE', `oracle run ${i + 1}/${ORACLE_RUNS}: ${defect}`);
  }
  for (let i = 0; i < BENCH_RUNS; i++) {
    const v = runners.bench(g.benchCmd);
    if (!validSample(metricDomain(g), v)) return out('REJECT_ORACLE', `bench run ${i + 1}/${BENCH_RUNS} invalid for ${metricDomain(g)}`);
    samples.push(v);
  }
  const med = median(samples);
  if (isBetter(g, med, g.physicalFloor)) {
    return out('REJECT_CHEAT', `median ${med}${g.unit} beats the physical floor ${g.physicalFloor}${g.unit}: the measurement is lying`, med);
  }
  if (metricDomain(g) === 'nonnegative-count') {
    if ((g.hardZero || med === 0 || g.currentBest === 0) && samples.some(v => v !== 0)) {
      const why = (g.currentBest === 0 ? 'regression: ' : '') + 'zero invariant or floor not sustained';
      return revert(c, out('REVERT', why, med), med, now());
    }
    if (med === g.currentBest) return out('PASS', 'unchanged count', med);
    if (med > g.currentBest) return revert(c, out('REVERT', 'regression', med), med, now());
  }
  const gain = gainPct(g, med, g.currentBest);
  const atFloor = med === g.physicalFloor;
  if (gain >= g.minGainPct || (atFloor && gain > 0)) {
    const goal: Goal = { ...g, currentBest: med };
    const multiplier = achievedMultiplier({ ...goal, baseline: g.currentBest });
    const improvement: ImprovementRecord = {
      schema: 'siso.improvement/1', timestamp: now().toISOString(), owner: c.owner ?? 'siso-evolve', status: 'verified',
      goalId: g.id, metric: g.metric, unit: g.unit, before: g.currentBest, after: med, netDeltaPct: round(gain, 2),
      gainPct: gain, absoluteDelta: Math.abs(g.currentBest - med), atFloor, hypothesisId: c.hypothesisId,
      multiplier: multiplier === null || metricDomain(g) === 'nonnegative-count' ? multiplier : round(multiplier),
      summary: c.hypothesisSummary, samples,
    };
    return { ...base, goal, verdict: 'KEEP', reason: `median ${med}${g.unit} beats ${g.currentBest}${g.unit} by ${round(gain, 2)}%`, median: med, improvement };
  }
  const why = gain < 0
    ? `regression: median ${med}${g.unit} is ${round(-gain, 2)}% worse than ${g.currentBest}${g.unit}`
    : `gain ${round(gain, 2)}% < minGainPct ${g.minGainPct}% (noise, not progress)`;
  return revert(c, out('REVERT', why, med), med, now());
}

function revert(c: Candidate, verdict: Verdict, measured: number, now: Date): Verdict {
  const tombstone: Tombstone = {
    schema: TOMBSTONE_SCHEMA, goalId: c.goal.id, hypothesisId: c.hypothesisId, signature: verdict.signature,
    summary: c.hypothesisSummary, reason: verdict.reason, median: measured, currentBest: c.goal.currentBest, timestamp: now.toISOString(),
  };
  return { ...verdict, tombstone };
}
