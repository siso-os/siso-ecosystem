// Impossible Goals: the typed, validated scoreboard an autonomous ratchet climbs.
// Every goal names one measurable metric, the baseline it started from, the physical floor nobody can beat, and the
// best value ever verified. `currentBest` only ever moves toward `physicalFloor` (see ratchet.ts).
// IMPOSSIBLE-GOALS.json: { "schema": "siso.impossible-goals/1", "goals": [Goal, ...] }

export type Direction = 'min' | 'max';

export interface AntiCheatChecks {
  /** The oracle must report at least this many tests (a vacuous green is not a green). */
  readonly minTests: number;
  /** The oracle must report zero skipped, todo or cancelled tests. */
  readonly zeroSkips: boolean;
  /** The oracle must report at least this many killed mutants (0 = not checked). */
  readonly requiredMutantKills: number;
  /** A candidate touching any of these paths is refused before anything runs. */
  readonly forbidPathGlobs: readonly string[];
  /** Explicit exceptions to the built-in forbidden paths (oracle, mutants, invariants, locks, the goals file itself). */
  readonly allowPathGlobs: readonly string[];
}

export interface Goal {
  readonly id: string;
  readonly title: string;
  readonly domain: string;
  readonly metric: string;
  readonly unit: string;
  readonly direction: Direction;
  readonly baseline: number;
  readonly physicalFloor: number;
  readonly currentBest: number;
  readonly minGainPct: number;
  readonly roiWeight: number;
  readonly oracleCmd: readonly string[];
  readonly benchCmd: readonly string[];
  readonly antiCheatChecks: AntiCheatChecks;
}

export interface GoalsFile {
  readonly schema: 'siso.impossible-goals/1';
  readonly goals: readonly Goal[];
}

export const GOALS_SCHEMA = 'siso.impossible-goals/1';
export const DEFAULT_MIN_GAIN_PCT = 5;

export class GoalError extends Error {
  override readonly name = 'GoalError';
}

type Obj = { readonly [k: string]: unknown };
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (where: string, msg: string): never => { throw new GoalError(`${where}: ${msg}`); };

function str(o: Obj, k: string, where: string): string {
  const v = o[k];
  if (typeof v !== 'string' || v.trim() === '') return fail(where, `"${k}" must be a non-empty string`);
  return v;
}
function num(o: Obj, k: string, where: string, fallback?: number): number {
  const v = o[k] ?? fallback;
  if (typeof v !== 'number' || !Number.isFinite(v)) return fail(where, `"${k}" must be a finite number`);
  return v;
}
function argv(o: Obj, k: string, where: string): readonly string[] {
  const v = o[k];
  if (!Array.isArray(v) || v.length === 0) return fail(where, `"${k}" must be a non-empty argv array (never a shell string)`);
  const out: string[] = [];
  for (const a of v) {
    if (typeof a !== 'string' || a === '') return fail(where, `"${k}" entries must be non-empty strings`);
    out.push(a);
  }
  return out;
}
function globs(o: Obj, k: string, where: string): readonly string[] {
  const v = o[k];
  if (v === undefined) return [];
  if (!Array.isArray(v)) return fail(where, `"${k}" must be an array of globs`);
  const out: string[] = [];
  for (const g of v) {
    if (typeof g !== 'string' || g === '') return fail(where, `"${k}" entries must be non-empty strings`);
    out.push(g);
  }
  return out;
}

function parseAntiCheat(v: unknown, where: string): AntiCheatChecks {
  const o: Obj = v === undefined ? {} : isObj(v) ? v : fail(where, '"antiCheatChecks" must be an object');
  const minTests = num(o, 'minTests', where, 1);
  const kills = num(o, 'requiredMutantKills', where, 0);
  if (!Number.isInteger(minTests) || minTests < 1) fail(where, '"minTests" must be an integer >= 1');
  if (!Number.isInteger(kills) || kills < 0) fail(where, '"requiredMutantKills" must be an integer >= 0');
  const zs = o['zeroSkips'] ?? true;
  if (typeof zs !== 'boolean') fail(where, '"zeroSkips" must be a boolean');
  return {
    minTests, zeroSkips: zs === true, requiredMutantKills: kills,
    forbidPathGlobs: globs(o, 'forbidPathGlobs', where), allowPathGlobs: globs(o, 'allowPathGlobs', where),
  };
}

/** Validates one goal. Throws GoalError naming the goal and field on any defect. */
export function parseGoal(v: unknown, index = 0): Goal {
  const at = `goals[${index}]`;
  const o = isObj(v) ? v : fail(at, 'must be an object');
  const id = str(o, 'id', at);
  const where = `goal ${id}`;
  const dir = o['direction'];
  if (dir !== 'min' && dir !== 'max') fail(where, '"direction" must be "min" or "max"');
  const direction: Direction = dir === 'max' ? 'max' : 'min';
  const baseline = num(o, 'baseline', where);
  const physicalFloor = num(o, 'physicalFloor', where);
  const currentBest = num(o, 'currentBest', where, baseline);
  const minGainPct = num(o, 'minGainPct', where, DEFAULT_MIN_GAIN_PCT);
  const roiWeight = num(o, 'roiWeight', where, 1);
  if (baseline <= 0 || physicalFloor <= 0 || currentBest <= 0) fail(where, 'baseline, physicalFloor and currentBest must be > 0');
  if (minGainPct <= 0 || minGainPct >= 100) fail(where, '"minGainPct" must be in (0, 100)');
  if (roiWeight <= 0) fail(where, '"roiWeight" must be > 0');
  const better = (a: number, b: number): boolean => (direction === 'min' ? a <= b : a >= b);
  if (!better(physicalFloor, baseline)) fail(where, `"physicalFloor" must be at least as good as "baseline" for direction ${direction}`);
  if (!better(currentBest, baseline)) fail(where, '"currentBest" can never be worse than "baseline"');
  if (!better(physicalFloor, currentBest)) fail(where, '"currentBest" cannot beat the physical floor');
  return {
    id, title: str(o, 'title', where), domain: str(o, 'domain', where), metric: str(o, 'metric', where), unit: str(o, 'unit', where),
    direction, baseline, physicalFloor, currentBest, minGainPct, roiWeight,
    oracleCmd: argv(o, 'oracleCmd', where), benchCmd: argv(o, 'benchCmd', where),
    antiCheatChecks: parseAntiCheat(o['antiCheatChecks'], where),
  };
}

/** Parses an IMPOSSIBLE-GOALS.json document (already JSON-decoded). Goal ids must be unique. */
export function parseGoals(doc: unknown): GoalsFile {
  const o = isObj(doc) ? doc : fail('IMPOSSIBLE-GOALS', 'must be an object');
  if (o['schema'] !== GOALS_SCHEMA) fail('IMPOSSIBLE-GOALS', `"schema" must be "${GOALS_SCHEMA}"`);
  const list = o['goals'];
  if (!Array.isArray(list) || list.length === 0) return fail('IMPOSSIBLE-GOALS', '"goals" must be a non-empty array');
  const goals = list.map((g, i) => parseGoal(g, i));
  const seen = new Set<string>();
  for (const g of goals) {
    if (seen.has(g.id)) fail('IMPOSSIBLE-GOALS', `goal id ${g.id} listed twice`);
    seen.add(g.id);
  }
  return { schema: GOALS_SCHEMA, goals };
}

/** How far the floor is from the baseline: the total multiplier physics allows (>= 1). */
export function gapMultiplier(g: Goal): number {
  return g.direction === 'min' ? g.baseline / g.physicalFloor : g.physicalFloor / g.baseline;
}

/** How much of that multiplier is already banked (>= 1). */
export function achievedMultiplier(g: Goal): number {
  return g.direction === 'min' ? g.baseline / g.currentBest : g.currentBest / g.baseline;
}

/** The multiplier still on the table between currentBest and the floor (>= 1). */
export function remainingMultiplier(g: Goal): number {
  return g.direction === 'min' ? g.currentBest / g.physicalFloor : g.physicalFloor / g.currentBest;
}

/** Progress toward the floor on a log scale (multipliers compound), 0..100. */
export function progressToFloorPct(g: Goal): number {
  const gap = Math.log(gapMultiplier(g));
  if (gap <= 0) return 100;
  return Math.min(100, Math.max(0, (Math.log(achievedMultiplier(g)) / gap) * 100));
}

/** Compounding ROI: log of the remaining multiplier, weighted. A goal sitting on its floor scores 0. */
export function goalScore(g: Goal): number {
  return Math.log(remainingMultiplier(g)) * g.roiWeight;
}

/** Highest remaining compounding gap x roiWeight first; ties broken by id for a deterministic order. */
export function rankGoals(goals: readonly Goal[]): Goal[] {
  return goals.toSorted((a, b) => goalScore(b) - goalScore(a) || a.id.localeCompare(b.id));
}

/** Whether `value` is strictly better than `than` for the goal's direction. */
export function isBetter(g: Goal, value: number, than: number): boolean {
  return g.direction === 'min' ? value < than : value > than;
}

/** Percentage gain of `value` over `from` in the goal's direction (negative = regression). */
export function gainPct(g: Goal, value: number, from: number): number {
  return g.direction === 'min' ? ((from - value) / from) * 100 : ((value - from) / from) * 100;
}
