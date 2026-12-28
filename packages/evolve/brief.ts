// Deterministic prompt packet for the cross-vendor cast: moonshot (neon) -> builder (opus) -> breaker (astra).
// Same goal + same tombstones => byte-identical brief. Hard budget: under 600 tokens (chars / 4, rounded up).
import { achievedMultiplier, gapMultiplier, progressToFloorPct, remainingMultiplier } from './goals.ts';
import type { Goal } from './goals.ts';
import { forbiddenGlobs } from './ratchet.ts';
import { recentTombstones } from './tombstones.ts';
import type { Tombstone } from './tombstones.ts';

export const BRIEF_SCHEMA = 'siso.evolve-brief/1';
export const BRIEF_TOKEN_BUDGET = 600;

export interface CastRole {
  readonly role: 'moonshot' | 'builder' | 'breaker';
  readonly agent: string;
  readonly job: string;
}

export const DEFAULT_CAST: readonly CastRole[] = [
  { role: 'moonshot', agent: 'neon', job: 'propose 1 hypothesis aimed at the floor, not +5%' },
  { role: 'builder', agent: 'opus', job: 'implement it; touch no banned path' },
  { role: 'breaker', agent: 'astra', job: 'attack it: oracle gaps, bench noise, hidden skips' },
];

export interface Brief {
  readonly schema: typeof BRIEF_SCHEMA;
  readonly goal: string;
  readonly title: string;
  readonly metric: string;
  readonly direction: 'min' | 'max';
  readonly baseline: number;
  readonly currentBest: number;
  readonly physicalFloor: number;
  readonly gapMultiplier: number | null;
  readonly achievedMultiplier: number | null;
  readonly remainingMultiplier: number | null;
  readonly progressToFloorPct: number;
  readonly minGainPct: number;
  readonly oracleCmd: readonly string[];
  readonly benchCmd: readonly string[];
  readonly banned: readonly string[];
  readonly rules: readonly string[];
  readonly cast: readonly CastRole[];
  readonly deadEnds: readonly string[];
}

const r2 = (n: number): number => Number(n.toFixed(2));
const roundedRatio = (value: number | null): number | null => value === null ? null : r2(value);
const RULES: readonly string[] = [
  'oracle x2 must pass: 0 fail, 0 skip',
  'median of 3 bench runs must gain >= minGainPct',
  'banned paths => REJECT_CHEAT before anything runs',
  'beating the physical floor => REJECT_CHEAT',
  'a tombstoned idea => REJECT_TOMBSTONE',
];

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

/** Builds the brief, dropping the oldest dead ends (then trimming their text) until it fits the token budget. */
export function buildBrief(goal: Goal, tombstones: readonly Tombstone[], cast: readonly CastRole[] = DEFAULT_CAST): Brief {
  const ends = recentTombstones(tombstones, goal.id, 10).map((t) => `${t.hypothesisId}: ${t.summary.slice(0, 60)} (${t.reason.slice(0, 50)})`);
  const banned = [...new Set(forbiddenGlobs(goal))];
  const make = (deadEnds: readonly string[]): Brief => ({
    schema: BRIEF_SCHEMA, goal: goal.id, title: goal.title, metric: `${goal.metric} (${goal.unit})`, direction: goal.direction,
    baseline: goal.baseline, currentBest: goal.currentBest, physicalFloor: goal.physicalFloor,
    gapMultiplier: roundedRatio(gapMultiplier(goal)), achievedMultiplier: roundedRatio(achievedMultiplier(goal)),
    remainingMultiplier: roundedRatio(remainingMultiplier(goal)), progressToFloorPct: r2(progressToFloorPct(goal)),
    minGainPct: goal.minGainPct, oracleCmd: goal.oracleCmd, benchCmd: goal.benchCmd, banned, cast, deadEnds,
    rules: goal.domain === 'nonnegative-count'
      ? [...RULES, goal.hardZero ? 'all 3 counts must be zero' : 'claim or hold zero only with 3 zero counts']
      : RULES,
  });
  let kept = ends;
  let brief = make(kept);
  while (estimateTokens(renderBrief(brief)) >= BRIEF_TOKEN_BUDGET && kept.length > 0) {
    kept = kept.slice(0, -1);
    brief = make(kept);
  }
  return brief;
}

// Keep ratios nullable for arithmetic and spell out the reason in the rendered prompt.
export function briefPacket(b: Brief) {
  const unavailable = b.currentBest === b.physicalFloor ? 'at floor' : 'undefined';
  return {
    ...b, gapMultiplier: b.gapMultiplier ?? unavailable, achievedMultiplier: b.achievedMultiplier ?? unavailable,
    remainingMultiplier: b.remainingMultiplier ?? unavailable,
  };
}

/** Compact single-line JSON: the exact packet handed to each cast member. */
export function renderBrief(b: Brief): string {
  return JSON.stringify(briefPacket(b));
}
