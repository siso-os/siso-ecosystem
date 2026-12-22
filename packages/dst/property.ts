// forAll: a zero-dependency property runner on SeededRng. A failure names the seed that reproduces it.
import { requireRuns } from '../contract/contract.api.ts';
import { SeededRng } from './rng.ts';

export type Gen<T> = (rng: SeededRng) => T;

export type PropertyOptions = { readonly runs: number; readonly seed: number };

class PropertyFailure extends Error {
  override readonly name = 'PropertyFailure';
}

export function forAll<T>(gen: Gen<T>, property: (value: T) => boolean | void, options: PropertyOptions): void {
  requireRuns('forAll runs', options.runs);
  for (let run = 0; run < options.runs; run++) {
    const seed = options.seed + run;
    const value = gen(new SeededRng(seed));
    let held: boolean | void;
    try {
      held = property(value);
    } catch (error) {
      throw new PropertyFailure(`property threw on seed ${seed} for ${JSON.stringify(value)}: ${String(error)}`);
    }
    if (held === false) throw new PropertyFailure(`property failed on seed ${seed} for ${JSON.stringify(value)}`);
  }
}

export const gen = {
  int: (lo: number, hi: number): Gen<number> => (rng) => rng.int(lo, hi),
  float: (scale: number): Gen<number> => (rng) => (rng.float() - 0.5) * scale,
  array: <T>(item: Gen<T>, maxLength: number): Gen<T[]> => (rng) => Array.from({ length: rng.int(0, maxLength) }, () => item(rng)),
  oneOf: <T>(items: readonly T[]): Gen<T> => (rng) => rng.pick(items),
  string: (alphabet: string, maxLength: number): Gen<string> => (rng) =>
    Array.from({ length: rng.int(0, maxLength) }, () => alphabet[rng.int(0, alphabet.length - 1)] ?? '').join(''),
};
