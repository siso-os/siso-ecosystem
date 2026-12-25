export function Sum({ nums, by }: { nums: number[]; by: Record<string, number> }) {
  let total = 0;
  for (const n of nums) total += n;
  const names: string[] = [];
  for (const key in by) names.push(key);
  let i = 0;
  do { i += 1; } while (i < nums.length);
  return <p>{total} {names.join()} {i}</p>;
}
export const FIXTURE_ENTRYPOINT = { fn: Sum, params: [{ nums: [], by: {} }], sequentialRenders: [{ nums: [1, 2], by: { a: 1 } }, { nums: [3], by: { a: 1, b: 2 } }, { nums: [3], by: {} }] };
