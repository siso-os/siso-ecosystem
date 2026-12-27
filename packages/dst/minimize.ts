// SPDX-License-Identifier: MIT
// Algebraic trace minimizer: shrinks any failing operation trace to a minimal deterministic counterexample
// by iterating four stages until a fixed point:
//   1. budgeted ddmin subsequence deletion (1-minimal);
//   2. per-step algebraic simplification via simplify(op);
//   3. adjacent op coalescing via merge(a, b);
//   4. exhaustive shortest-subsequence search once length <= exhaustiveUpTo (default 12), re-entering
//      simplify/merge whenever removing co-dependent steps unlocks new reductions.

export const EXHAUSTIVE_UP_TO = 12;
const DEFAULT_BUDGET = 20_000;
const DEFAULT_MAX_ROUNDS = 32;
const MAX_EXHAUSTIVE_N = 20;

export interface MinimizeOptions<T> {
  /** Simpler replacements for a single step, ordered simplest first. */
  readonly simplify?: (op: T) => readonly T[];
  /** Coalesce two adjacent steps into a single step, or null if not mergeable. */
  readonly merge?: (a: T, b: T) => T | null;
  /** Maximum predicate evaluations across all stages (default 20_000). */
  readonly budget?: number;
  /** Maximum trace length eligible for the exhaustive shortest-subset pass (default 12, max 20). */
  readonly exhaustiveUpTo?: number;
  /** Maximum algebraic fixpoint rounds (default 32). */
  readonly maxRounds?: number;
}

export interface MinimizeMetrics {
  readonly originalLength: number;
  readonly finalLength: number;
  readonly removed: number;
  readonly tries: number;
  readonly ddminReductions: number;
  readonly simplifySteps: number;
  readonly mergeSteps: number;
  readonly exhaustiveReductions: number;
  readonly rounds: number;
  /** True when the final trace has length <= exhaustiveUpTo and no shorter subsequence reproduces the failure. */
  readonly exhaustive: boolean;
  readonly budgetExhausted: boolean;
}

export interface MinimizedTrace<T> {
  readonly ops: readonly T[];
  readonly metrics: MinimizeMetrics;
}

/** Cuts a trace to its failing prefix [0, failAt] so trailing noise after the first breach is dropped upfront. */
export function prefixTo<T>(ops: readonly T[], failAt: number): readonly T[] {
  if (!Number.isSafeInteger(failAt)) throw new RangeError(`prefixTo: failAt must be a safe integer (got ${String(failAt)})`);
  const end = Math.max(0, Math.min(ops.length, failAt + 1));
  return ops.slice(0, end);
}

/** Lexicographic k-combinations of [0, n), structurally bounded by 2^n. */
function* combinations(n: number, k: number): Generator<number[]> {
  const idx = Array.from({ length: k }, (_, i) => i);
  const maxSteps = 1 << Math.min(n, MAX_EXHAUSTIVE_N);
  for (let step = 0; step < maxSteps; step++) {
    yield [...idx];
    let i = k - 1;
    while (i >= 0 && idx[i] === n - k + i) i--;
    if (i < 0) return;
    const next = (idx[i] ?? 0) + 1;
    idx[i] = next;
    for (let j = i + 1; j < k; j++) idx[j] = (idx[j - 1] ?? 0) + 1;
  }
}

function pickSubsequence<T>(ops: readonly T[], indices: readonly number[]): T[] {
  const out: T[] = [];
  for (const idx of indices) {
    const item = ops[idx];
    if (item !== undefined) out.push(item);
  }
  return out;
}

function validatePositiveInt(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`minimizeTrace: ${name} must be a positive safe integer (got ${String(value)})`);
  }
}

/**
 * Deterministically minimizes `ops` with respect to predicate `fails`.
 * Throws RangeError if `fails(ops)` is false or options are out of range.
 */
export function minimizeTrace<T>(
  ops: readonly T[],
  fails: (candidate: readonly T[]) => boolean,
  options: MinimizeOptions<T> = {},
): MinimizedTrace<T> {
  const simplify = options.simplify ?? ((): readonly T[] => []);
  const merge = options.merge ?? ((): T | null => null);
  const budget = options.budget ?? DEFAULT_BUDGET;
  const exhaustiveUpTo = options.exhaustiveUpTo ?? EXHAUSTIVE_UP_TO;
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;

  validatePositiveInt('budget', budget);
  validatePositiveInt('maxRounds', maxRounds);
  if (!Number.isSafeInteger(exhaustiveUpTo) || exhaustiveUpTo < 0 || exhaustiveUpTo > MAX_EXHAUSTIVE_N) {
    throw new RangeError(`minimizeTrace: exhaustiveUpTo must be an integer in 0..${MAX_EXHAUSTIVE_N}`);
  }

  let tries = 0;
  let ddminReductions = 0;
  let simplifySteps = 0;
  let mergeSteps = 0;
  let exhaustiveReductions = 0;
  let rounds = 0;
  let exhaustive = false;

  const hasBudget = (): boolean => tries < budget;

  const test = (candidate: readonly T[]): boolean => {
    tries++;
    return fails(candidate);
  };

  if (!test(ops)) {
    throw new RangeError('minimizeTrace: input trace does not reproduce the failure');
  }

  let cur: readonly T[] = ops;

  if (cur.length === 0) {
    return {
      ops: [],
      metrics: {
        originalLength: 0,
        finalLength: 0,
        removed: 0,
        tries,
        ddminReductions,
        simplifySteps,
        mergeSteps,
        exhaustiveReductions,
        rounds,
        exhaustive: true,
        budgetExhausted: false,
      },
    };
  }

  if (tries < budget && test([])) {
    ddminReductions++;
    return {
      ops: [],
      metrics: {
        originalLength: ops.length,
        finalLength: 0,
        removed: ops.length,
        tries,
        ddminReductions,
        simplifySteps,
        mergeSteps,
        exhaustiveReductions,
        rounds,
        exhaustive: true,
        budgetExhausted: tries >= budget,
      },
    };
  }

  const runDdmin = (): void => {
    let n = 2;
    while (cur.length >= 2 && hasBudget()) {
      const size = Math.ceil(cur.length / n);
      let cut = false;
      for (let start = 0; start < cur.length && hasBudget(); start += size) {
        const rest = [...cur.slice(0, start), ...cur.slice(start + size)];
        if (rest.length > 0 && test(rest)) {
          cur = rest;
          ddminReductions++;
          n = Math.max(n - 1, 2);
          cut = true;
          break;
        }
      }
      if (cut) continue;
      if (n >= cur.length) break;
      n = Math.min(n * 2, cur.length);
    }
  };

  runDdmin();

  for (let round = 0; round < maxRounds && hasBudget(); round++) {
    rounds++;
    let changed = false;

    for (let i = 0; i < cur.length && hasBudget(); i++) {
      const op = cur[i];
      if (op === undefined) continue;
      for (const simpler of simplify(op)) {
        if (!hasBudget()) break;
        if (Object.is(simpler, op)) continue;
        const cand = cur.with(i, simpler);
        if (test(cand)) {
          cur = cand;
          simplifySteps++;
          changed = true;
          break;
        }
      }
    }

    for (let i = 0; i + 1 < cur.length && hasBudget(); i++) {
      const a = cur[i];
      const b = cur[i + 1];
      if (a === undefined || b === undefined) continue;
      const merged = merge(a, b);
      if (merged === null) continue;
      const cand = [...cur.slice(0, i), merged, ...cur.slice(i + 2)];
      if (test(cand)) {
        cur = cand;
        mergeSteps++;
        changed = true;
        i--;
      }
    }

    if (changed) {
      exhaustive = false;
      if (tries < budget) runDdmin();
      continue;
    }

    if (cur.length <= 1) {
      exhaustive = cur.length <= exhaustiveUpTo;
      break;
    }

    if (cur.length > exhaustiveUpTo) break;

    let shrunkExhaustive = false;
    let ranOut = false;
    search: for (let k = 1; k < cur.length; k++) {
      for (const pick of combinations(cur.length, k)) {
        if (tries >= budget) {
          ranOut = true;
          break search;
        }
        const cand = pickSubsequence(cur, pick);
        if (test(cand)) {
          cur = cand;
          exhaustiveReductions++;
          shrunkExhaustive = true;
          break search;
        }
      }
    }

    if (shrunkExhaustive) {
      exhaustive = false;
      continue;
    }
    exhaustive = !ranOut;
    break;
  }

  if (!exhaustive && cur.length <= 1 && cur.length <= exhaustiveUpTo && tries < budget) {
    exhaustive = true;
  }

  return {
    ops: cur,
    metrics: {
      originalLength: ops.length,
      finalLength: cur.length,
      removed: ops.length - cur.length,
      tries,
      ddminReductions,
      simplifySteps,
      mergeSteps,
      exhaustiveReductions,
      rounds,
      exhaustive,
      budgetExhausted: tries >= budget,
    },
  };
}
