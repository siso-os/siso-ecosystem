// SeededRng: Mulberry32, a 32-bit deterministic PRNG. Same seed, same stream, every machine.
import { invariant } from '../contract/index.ts';

export class SeededRng {
  #state: number;
  readonly seed: number;

  constructor(seed: number) {
    invariant(Number.isSafeInteger(seed), `SeededRng: seed must be an integer, got ${seed}`);
    this.seed = seed;
    this.#state = seed >>> 0;
  }

  /** Next unsigned 32-bit integer. */
  nextU32(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  /** Float in [0, 1). */
  float(): number {
    return this.nextU32() / 4294967296;
  }

  /** Integer in [lo, hi], both inclusive. */
  int(lo: number, hi: number): number {
    invariant(Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && lo <= hi, `SeededRng.int: bad range [${lo}, ${hi}]`);
    return lo + Math.floor(this.float() * (hi - lo + 1));
  }

  /** True with probability p in [0, 1]. */
  chance(p: number): boolean {
    invariant(p >= 0 && p <= 1, `SeededRng.chance: p=${p} outside [0, 1]`);
    return this.float() < p;
  }

  pick<T>(items: readonly T[]): T {
    invariant(items.length > 0, 'SeededRng.pick: empty list');
    const item = items[this.int(0, items.length - 1)];
    invariant(item !== undefined, 'SeededRng.pick: index in range');
    return item;
  }

  /** An independent child stream, derived deterministically from this one. */
  fork(): SeededRng {
    return new SeededRng(this.nextU32() ^ 0x9e3779b9);
  }
}

// Blackman and Vigna's xoshiro256** with SplitMix64 initialization (prng.di.unimi.it).
const word = (x: bigint): bigint => BigInt.asUintN(64, x);
const rotate = (x: bigint, k: bigint): bigint => word(x << k) | (x >> (64n - k));

export class Xoshiro256 {
  #a: bigint;
  #b: bigint;
  #c: bigint;
  #d: bigint;

  constructor(seed: bigint) {
    invariant(word(seed) === seed, 'seed must be an unsigned 64-bit integer');
    let state = seed;
    function splitMix64(): bigint {
      state = word(state + 0x9e3779b97f4a7c15n);
      let z = word((state ^ (state >> 30n)) * 0xbf58476d1ce4e5b9n);
      z = word((z ^ (z >> 27n)) * 0x94d049bb133111ebn);
      return z ^ (z >> 31n);
    }
    this.#a = splitMix64();
    this.#b = splitMix64();
    this.#c = splitMix64();
    this.#d = splitMix64();
  }

  nextU64(): bigint {
    const result = word(rotate(word(this.#b * 5n), 7n) * 9n);
    const t = word(this.#b << 17n);
    this.#c ^= this.#a;
    this.#d ^= this.#b;
    this.#b ^= this.#c;
    this.#a ^= this.#d;
    this.#c ^= t;
    this.#d = rotate(this.#d, 45n);
    return result;
  }

  float(): number {
    return Number(this.nextU64() >> 11n) / 2 ** 53;
  }

  chance(p: number): boolean {
    invariant(p >= 0 && p <= 1, 'probability outside [0, 1]');
    return this.float() < p;
  }
}
