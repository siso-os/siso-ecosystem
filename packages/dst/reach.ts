// State-signature guidance (Frontier-3 U3): a mutate-and-keep loop that keeps any input reaching a (name, value) pair
// it has never seen. The signature is one line the caller writes for each depth-like quantity (longest tip streak,
// queue length, retries used), so the search climbs the counter a step at a time where blind random needs the whole
// streak by luck. Measured on a counter bug: guided 15 ms / 1,489 inputs, blind 0 of 5 in 10 s (798k inputs each);
// V8 coverage guidance found 0 of 5 there, because every block of a counter loop is already covered at depth 1.
// Pure: inputs, mutation and order come from the seeded RNG; cost is counted in inputs, never in wall time.
import { SeededRng } from './rng.ts';

export interface SearchSpec<T> {
  readonly seed: number;
  readonly budget: number;
  readonly random: (rng: SeededRng) => T;
  readonly mutate: (input: T, rng: SeededRng) => T;
  /** Runs one input: did it fail, and which (name:value) signature points did it reach. */
  readonly run: (input: T) => { readonly failed: boolean; readonly signature: readonly string[] };
}
export interface SearchResult<T> { readonly found: T | null; readonly inputs: number; readonly corpus: number; readonly signatures: number }

/** Fresh random inputs until one fails or the budget is spent. */
export function blindSearch<T>(spec: SearchSpec<T>): SearchResult<T> {
  const rng = new SeededRng(spec.seed);
  const seen = new Set<string>();
  for (let n = 1; n <= spec.budget; n++) {
    const input = spec.random(rng);
    const r = spec.run(input);
    for (const s of r.signature) seen.add(s);
    if (r.failed) return { found: input, inputs: n, corpus: 0, signatures: seen.size };
  }
  return { found: null, inputs: spec.budget, corpus: 0, signatures: seen.size };
}

/** Mutate kept inputs (the newest half the time); keep a mutant only when it reaches a signature never seen before. */
export function guidedSearch<T>(spec: SearchSpec<T>): SearchResult<T> {
  const rng = new SeededRng(spec.seed);
  const seen = new Set<string>();
  const corpus: T[] = [];
  for (let n = 1; n <= spec.budget; n++) {
    const parent = corpus.length === 0 ? null : rng.chance(0.5) ? corpus[corpus.length - 1] : rng.pick(corpus);
    const input = parent === null || parent === undefined ? spec.random(rng) : spec.mutate(parent, rng);
    const r = spec.run(input);
    if (r.failed) return { found: input, inputs: n, corpus: corpus.length, signatures: seen.size };
    const fresh = r.signature.filter((s) => !seen.has(s));
    for (const s of fresh) seen.add(s);
    if (fresh.length > 0) corpus.push(input);
  }
  return { found: null, inputs: spec.budget, corpus: corpus.length, signatures: seen.size };
}
