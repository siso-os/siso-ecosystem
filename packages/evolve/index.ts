// Goal ratchets and deflation.
export { evaluateEvolutionCandidate, selectBestCandidate } from './deflate.ts';
export type { EvalMetrics, EvolutionDecision } from './deflate.ts';
export {
  achievedMultiplier, DEFAULT_MIN_GAIN_PCT, gainPct, gapMultiplier, GOALS_SCHEMA, GoalError, goalScore, isBetter, metricDomain, parseGoal, parseGoals,
  progressToFloorPct, rankGoals, remainingMultiplier,
} from './goals.ts';
export type { AntiCheatChecks, Direction, Goal, GoalsFile, MetricDomain } from './goals.ts';
export { BENCH_RUNS, BUILTIN_FORBIDDEN, cheatPath, evaluateCandidate, forbiddenGlobs, median, ORACLE_RUNS, oracleDefect } from './ratchet.ts';
export type { Candidate, ImprovementRecord, Verdict, VerdictKind } from './ratchet.ts';
export { defaultRunners, parseBenchOutput, parseOracleOutput } from './runners.ts';
export type { OracleResult, Runners } from './runners.ts';
export { findTombstone, hypothesisSignature, parseTombstones, recentTombstones, TOMBSTONE_SCHEMA } from './tombstones.ts';
export type { Tombstone } from './tombstones.ts';
export { BRIEF_SCHEMA, BRIEF_TOKEN_BUDGET, buildBrief, DEFAULT_CAST, estimateTokens, renderBrief } from './brief.ts';
export type { Brief, CastRole } from './brief.ts';
export { globToRegExp, matchesAny } from './glob.ts';
export { main } from './cli.ts';
