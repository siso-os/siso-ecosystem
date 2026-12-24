// The question of the proved core (core/src/main.rt), in plain code: a second opinion beside it, never the one that lets a run be skipped.
// holds.test.ts holds it to the answers that the proved program gave.

/** `kept` and `now` are one byte (1: the run passed and nothing was lost), then rows of 64: which input (32), its state (32). */
export function holds(kept: Uint8Array, now: Uint8Array): boolean {
  const n = kept.length;
  if (n !== now.length || n < 65 || (n - 1) % 64 !== 0 || kept[0] !== 1) return false;
  if (kept.some((x, i) => x !== now[i])) return false;
  for (let at = 33; at < n; at += 64) if (kept.subarray(at, at + 32).every((x) => x === 0)) return false;
  return true;
}
