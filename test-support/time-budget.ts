/** A wall-clock budget for a test assertion: `ms` times SISO_TIME_SCALE (default 1). A loaded run such as the cert's
 *  pass^3 raises the scale; bench, run alone on a quiet machine, keeps measuring real latency. */
export const timeBudget = (ms: number): number => ms * Math.max(1, Number(process.env['SISO_TIME_SCALE'] ?? '1') || 1);
