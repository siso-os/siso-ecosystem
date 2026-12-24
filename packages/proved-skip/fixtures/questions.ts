// Questions for the core, the same every time: whole records, and records with one thing wrong. bin/race-holds.ts puts them to the proved
// program; holds.test.ts holds the plain code to the answers it gave.
export function questions(count: number): (readonly [Uint8Array, Uint8Array])[] {
  let seed = 20261224;
  const next = (n: number): number => { seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; return ((seed ^ (seed >>> 13)) >>> 0) % n; };
  return Array.from({ length: count }, () => {
    const rows = 1 + next(4), kept = Uint8Array.from({ length: 1 + rows * 64 }, (_, i) => i === 0 ? 1 : next(4) === 0 ? 0 : next(256));
    const both = (f: (r: Uint8Array) => Uint8Array): readonly [Uint8Array, Uint8Array] => [f(kept), f(kept.slice())];
    const at = 1 + next(rows) * 64, wide = next(3) === 0 ? 31 : 32;
    switch (next(9)) {
      case 0: return [kept, kept.map((x, i) => i === next(kept.length) ? x ^ 1 : x)]; // one byte, or none, is another
      case 1: return both((r) => r.fill(next(2) === 0 ? 0 : 2, 0, 1)); // a red run
      case 2: return both((r) => r.fill(0, at + 64 - wide, at + 64)); // a state that is not known, or known by one byte
      case 3: return both((r) => r.fill(0, at, at + 32)); // a name of zeros is a name
      case 4: return both((r) => r.subarray(0, r.length - 1 - next(70))); // half a row, or a row less
      case 5: return [kept, kept.subarray(0, kept.length - 64)];
      case 6: return both((r) => r.subarray(0, next(3))); // nothing asked
      case 7: { const other = kept.slice(), i = next(kept.length); other[i] = (other[i] ?? 0) ^ (1 << next(8)); return [kept, other]; }
      default: return [kept, kept.slice()];
    }
  });
}
/** Yes and no as one bit each, in hex. */
export const answersOf = (says: readonly boolean[]): string =>
  says.map((y) => (y ? '1' : '0')).join('').replace(/.{4}/g, (b) => Number.parseInt(b, 2).toString(16));
