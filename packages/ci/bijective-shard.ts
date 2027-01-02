// Zero-table deterministic bijective CI test sharder backed by Lean 4.16 formal proof
// (`packages/formal/formal-lean/FormalLean/BijectiveShard.lean`).
//
// Maps test index i ∈ [0, N) to permuted rank r = (a * i + b) mod N with exact inverse
// i = (a⁻¹ * (r + N - (b mod N))) mod N whenever gcd(a, N) = 1.
// O(1) memory, O(1) rank/unrank, 0 duplicates, 0 dropped tests across arbitrary prime or composite N.

const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;
// Odd 64-bit golden-ratio constant for deterministic seed mixing.
const GOLDEN_MIX = 0x9e3779b97f4a7c15n;
const MASK_64 = (1n << 64n) - 1n;

export interface BijectiveShardPlan {
  readonly count: number;
  readonly shards: number;
  readonly multiplier: number;
  readonly offset: number;
  readonly inverse: number;
}

export interface BijectiveShardOptions {
  /** Deterministic seed (integer or string) used to derive `(multiplier, offset)` when not supplied explicitly. */
  readonly seed?: number | string;
  /** Optional explicit multiplier `a`; MUST satisfy `gcd(a, count) === 1` (fails closed otherwise). */
  readonly multiplier?: number;
  /** Optional explicit additive offset `b` (non-negative safe integer). */
  readonly offset?: number;
}

function assertSafeInt(value: number, name: string, min: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > MAX_SAFE_INT) {
    throw new RangeError(`${name} must be a safe integer >= ${String(min)} (got ${String(value)})`);
  }
}

/** Exact Euclidean greatest common divisor matching `FormalLean.BijectiveShard`. */
export function gcd(a: number, b: number): number {
  assertSafeInt(a, 'a', 0);
  assertSafeInt(b, 'b', 0);
  let x = a;
  let y = b;
  while (y !== 0) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x;
}

/** Extended Euclidean algorithm over BigInt returning `[g, x, y]` with `a*x + b*y = g`. */
function extGcdBig(a: bigint, b: bigint): readonly [bigint, bigint, bigint] {
  let oldR = a;
  let r = b;
  let oldS = 1n;
  let s = 0n;
  let oldT = 0n;
  let t = 1n;
  while (r !== 0n) {
    const q = oldR / r;
    const nextR = oldR - q * r;
    oldR = r;
    r = nextR;
    const nextS = oldS - q * s;
    oldS = s;
    s = nextS;
    const nextT = oldT - q * t;
    oldT = t;
    t = nextT;
  }
  return [oldR, oldS, oldT];
}

/** Canonical modular inverse `a⁻¹ mod modulus` in `[0, modulus)`; throws if `gcd(a, modulus) !== 1`. */
export function modInverse(a: number, modulus: number): number {
  assertSafeInt(a, 'a', 0);
  assertSafeInt(modulus, 'modulus', 1);
  if (modulus === 1) return 0;
  const n = BigInt(modulus);
  const aMod = BigInt(a) % n;
  const [g, x] = extGcdBig(aMod, n);
  if (g !== 1n) {
    throw new RangeError(`multiplier ${String(a)} is not coprime to count ${String(modulus)} (gcd = ${String(g)})`);
  }
  const canonical = ((x % n) + n) % n;
  return Number(canonical);
}

/** Deterministic FNV-1a + SplitMix64 hash of a seed into an unsigned 64-bit BigInt. */
function hashSeed(seed: number | string): bigint {
  let h = 0xcbf29ce484222325n;
  const text = typeof seed === 'number' ? `num:${String(seed)}` : `str:${seed}`;
  for (let i = 0; i < text.length; i += 1) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * 0x100000001b3n) & MASK_64;
  }
  h ^= h >> 30n;
  h = (h * 0xbf58476d1ce4e5b9n) & MASK_64;
  h ^= h >> 27n;
  h = (h * 0x94d049bb133111ebn) & MASK_64;
  h ^= h >> 31n;
  return h;
}

/**
 * Derive a deterministic multiplier `a ∈ [1, max(1, count - 1)]` guaranteed coprime to `count`.
 * Works for every `count >= 1` (prime, power of two, or arbitrary composite).
 */
export function deriveCoprimeMultiplier(count: number, seed: number | string = 0): number {
  assertSafeInt(count, 'count', 1);
  if (count === 1) return 1;
  const n = BigInt(count);
  const h = hashSeed(seed);
  // Start near golden-ratio stride to spread adjacent test indices across shards.
  const base = Number(((h ^ GOLDEN_MIX) % (n - 1n)) + 1n);
  let candidate = base;
  for (let step = 0; step < count; step += 1) {
    if (gcd(candidate, count) === 1) return candidate;
    candidate = candidate + 1 >= count ? 1 : candidate + 1;
  }
  // Unreachable because gcd(1, count) === 1, kept fail-closed for type soundness.
  return 1;
}

/**
 * Build an O(1)-memory bijective shard plan for `count` items across `shards` CI workers.
 * Fails closed if an explicit `multiplier` is not coprime to `count` (preventing collisions/drops).
 */
export function createBijectiveShardPlan(
  count: number,
  shards: number,
  options?: BijectiveShardOptions,
): BijectiveShardPlan {
  assertSafeInt(count, 'count', 1);
  assertSafeInt(shards, 'shards', 1);
  const seed = options?.seed ?? 0;
  const multiplier = options?.multiplier !== undefined
    ? options.multiplier
    : deriveCoprimeMultiplier(count, seed);
  assertSafeInt(multiplier, 'multiplier', 0);
  if (gcd(multiplier, count) !== 1) {
    throw new RangeError(
      `non-coprime multiplier rejected: gcd(${String(multiplier)}, ${String(count)}) = ${String(gcd(multiplier, count))} != 1`,
    );
  }
  const rawOffset = options?.offset !== undefined
    ? options.offset
    : Number((hashSeed(typeof seed === 'number' ? `off:${String(seed)}` : `off:${seed}`) % BigInt(count)));
  assertSafeInt(rawOffset, 'offset', 0);
  const offset = rawOffset % count;
  const inverse = modInverse(multiplier, count);
  return { count, shards, multiplier, offset, inverse };
}

/** O(1) forward bijection `rank = (a * index + b) mod N` matching `FormalLean.BijectiveShard.shardPerm`. */
export function rankOf(plan: BijectiveShardPlan, index: number): number {
  assertSafeInt(index, 'index', 0);
  if (index >= plan.count) {
    throw new RangeError(`index ${String(index)} out of bounds [0, ${String(plan.count)})`);
  }
  const n = BigInt(plan.count);
  const r = (BigInt(plan.multiplier) * BigInt(index) + BigInt(plan.offset)) % n;
  return Number(r);
}

/** O(1) exact inverse `index = (a⁻¹ * (rank + N - b mod N)) mod N` matching `FormalLean.BijectiveShard.shardUnperm`. */
export function unrankOf(plan: BijectiveShardPlan, rank: number): number {
  assertSafeInt(rank, 'rank', 0);
  if (rank >= plan.count) {
    throw new RangeError(`rank ${String(rank)} out of bounds [0, ${String(plan.count)})`);
  }
  const n = BigInt(plan.count);
  const bMod = BigInt(plan.offset) % n;
  const shifted = BigInt(rank) + (n - bMod);
  return Number((BigInt(plan.inverse) * shifted) % n);
}

/** O(1) shard assignment `s = rankOf(plan, index) % S` matching `FormalLean.BijectiveShard.shardBucket`. */
export function shardOf(plan: BijectiveShardPlan, index: number): number {
  return rankOf(plan, index) % plan.shards;
}

/** O(1) exact item count in 0-indexed shard `shardIndex`. Sizes across shards differ by at most 1. */
export function shardSize(plan: BijectiveShardPlan, shardIndex: number): number {
  assertSafeInt(shardIndex, 'shardIndex', 0);
  if (shardIndex >= plan.shards) {
    throw new RangeError(`shardIndex ${String(shardIndex)} out of bounds [0, ${String(plan.shards)})`);
  }
  if (shardIndex >= plan.count) return 0;
  return Math.floor((plan.count - 1 - shardIndex) / plan.shards) + 1;
}

/** O(1) `k`-th original item index assigned to `shardIndex`, matching `FormalLean.BijectiveShard.shardItemAt`. */
export function shardItemAt(plan: BijectiveShardPlan, shardIndex: number, k: number): number {
  assertSafeInt(shardIndex, 'shardIndex', 0);
  assertSafeInt(k, 'k', 0);
  if (shardIndex >= plan.shards) {
    throw new RangeError(`shardIndex ${String(shardIndex)} out of bounds [0, ${String(plan.shards)})`);
  }
  const rank = shardIndex + k * plan.shards;
  if (rank >= plan.count) {
    throw new RangeError(`position ${String(k)} out of bounds for shard ${String(shardIndex)}`);
  }
  return unrankOf(plan, rank);
}

/**
 * O(1)-memory lazy generator yielding every original item index assigned to `shardIndex`.
 * Never materializes a shuffle array of length `N`.
 */
export function* iterateShardIndices(plan: BijectiveShardPlan, shardIndex: number): Generator<number, void, void> {
  const len = shardSize(plan, shardIndex);
  for (let k = 0; k < len; k += 1) {
    yield shardItemAt(plan, shardIndex, k);
  }
}

/** Partition helper: returns the elements of `items` assigned to 0-indexed `shardIndex`. */
export function selectShardItems<T>(
  items: readonly T[],
  shardIndex: number,
  shards: number,
  options?: BijectiveShardOptions,
): readonly T[] {
  assertSafeInt(shards, 'shards', 1);
  assertSafeInt(shardIndex, 'shardIndex', 0);
  if (shardIndex >= shards) {
    throw new RangeError(`shardIndex ${String(shardIndex)} out of bounds [0, ${String(shards)})`);
  }
  if (items.length === 0) return [];
  const plan = createBijectiveShardPlan(items.length, shards, options);
  const out: T[] = [];
  for (const idx of iterateShardIndices(plan, shardIndex)) {
    const item = items[idx];
    if (item !== undefined) out.push(item);
  }
  return out;
}
