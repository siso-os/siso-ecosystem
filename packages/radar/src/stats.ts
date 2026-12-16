// Exact small-sample statistics for the speed gate. No clocks, no I/O.

export function median(xs: readonly number[]): number {
  if (!xs.length) return Number.NaN;
  const s = xs.toSorted((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] ?? Number.NaN) : (((s[m - 1] ?? Number.NaN) + (s[m] ?? Number.NaN)) / 2);
}

/** C(n, k) as a float; exact for the run counts used here (n <= 60). */
export function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= Math.min(k, n - k); i++) r = (r * (n - i + 1)) / i;
  return Math.round(r);
}

// Under the null, only one of C(n + m, n) equally likely labelings places every candidate time below every baseline time.
// Five samples per arm give a one-sided p-value of 1/252 for perfect separation.
export function separation(baselineMs: readonly number[], candidateMs: readonly number[]) {
  const n = candidateMs.length, m = baselineMs.length;
  const maxCandidateMs = Math.max(...candidateMs), minBaselineMs = Math.min(...baselineMs);
  const pFloor = 1 / choose(n + m, n);
  const separated = n > 0 && m > 0 && maxCandidateMs < minBaselineMs;
  return { separated, n, m, p: separated ? pFloor : null, pFloor, maxCandidateMs, minBaselineMs };
}
