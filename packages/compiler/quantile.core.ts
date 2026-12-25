/** The nearest-rank quantile, so that every number reported is one that was measured. */
export function quantile(values: readonly number[], q: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? 0;
}

/** One line of a table a person can read and GitHub can draw. */
export const row = (...cells: readonly (string | number)[]): string => `| ${cells.join(' | ')} |`;
