// TigerStyle assertions: state the negative space, crash on the impossible.

export class InvariantError extends Error {
  override readonly name = 'InvariantError';
}

/** Asserts a condition that must hold; the message names the broken invariant. */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvariantError(message);
}

/** The tail every refusal of an empty run ends with (testloop/exec.ts says it of a file with no test). */
export const VACUOUS = 'nothing would be checked, and a vacuous green is red';

/** A run count must be a positive whole number: 0, NaN, a fraction or a negative runs nothing and reports no failure. */
export function requireRuns(name: string, n: number): number {
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError(`${name} must be a positive whole number, got ${String(n)}: ${VACUOUS}`);
  return n;
}

/** Exhaustiveness check: the compiler proves this is never reached. */
export function unreachable(value: never, context = 'unreachable'): never {
  throw new InvariantError(`${context}: ${JSON.stringify(value)}`);
}

/**
 * A loop with a hard upper bound. `step` returns `true` to continue and `false` when done.
 * Exceeding `maxIterations` is an invariant violation, never a silent stop.
 */
export function boundedLoop(maxIterations: number, step: (iteration: number) => boolean): number {
  invariant(Number.isSafeInteger(maxIterations) && maxIterations >= 0, 'boundedLoop: maxIterations must be a non-negative safe integer');
  for (let i = 0; i < maxIterations; i++) {
    if (!step(i)) return i + 1;
  }
  throw new InvariantError(`boundedLoop: exceeded ${maxIterations} iterations`);
}
