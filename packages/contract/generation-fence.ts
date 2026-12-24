// Generation fence: a plan names the generation it was computed for, and the applier refuses any plan whose
// generation is not strictly ahead of the one already applied. A stale plan (computed before the last apply), a
// replayed plan (the same one twice) and a reordered plan (an older one arriving late) are all refused the same way.
// This is Kubernetes' metadata.generation / status.observedGeneration pair and a lease's fencing token, in one rule:
// refuse when plan.generation <= appliedGeneration.
import { err, ok } from './brand.ts';
import type { Parsed } from './brand.ts';

export interface Generational { readonly generation: number }

const isGeneration = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/**
 * The fence itself: only a generation strictly ahead of the applied one gets in, so a replayed or late plan never does.
 *
 * @ensures !result || (planGeneration > appliedGeneration && planGeneration !== appliedGeneration && appliedGeneration >= 0)
 * @ensures result || !(Number.isSafeInteger(planGeneration) && Number.isSafeInteger(appliedGeneration) && appliedGeneration >= 0 && planGeneration > appliedGeneration)
 */
function mayApply(planGeneration: number, appliedGeneration: number): boolean {
  return isGeneration(planGeneration) && isGeneration(appliedGeneration) && planGeneration > appliedGeneration;
}

/** ok(planGeneration) when the plan may apply; an error naming both generations when it is stale or malformed. */
export function checkFence(planGeneration: number, appliedGeneration: number): Parsed<number> {
  if (mayApply(planGeneration, appliedGeneration)) return ok(planGeneration);
  if (!isGeneration(planGeneration) || !isGeneration(appliedGeneration)) {
    return err(`generation fence: generations must be non-negative safe integers (plan ${planGeneration}, applied ${appliedGeneration})`);
  }
  return err(`generation fence: plan generation ${planGeneration} is not ahead of applied generation ${appliedGeneration} (stale, replayed or reordered plan)`);
}

/**
 * Holds the applied generation for one target. `apply` runs the effect only when the fence admits the plan, and
 * advances the applied generation only after the effect returned: a throwing effect leaves the fence where it was.
 */
export class GenerationFence {
  #applied: number;

  constructor(applied = 0) {
    const admitted = checkFence(applied + 1, applied);
    if (!admitted.ok) throw new RangeError(admitted.error);
    this.#applied = applied;
  }

  get applied(): number {
    return this.#applied;
  }

  apply<P extends Generational, R>(plan: P, effect: (plan: P) => R): Parsed<R> {
    const admitted = checkFence(plan.generation, this.#applied);
    if (!admitted.ok) return admitted;
    const value = effect(plan);
    this.#applied = plan.generation;
    return ok(value);
  }
}
