export function Sums({ a, b, on }: { a: number; b: number; on: boolean }) {
  const minus = -(a + b);
  const neither = !(on && a > 1);
  const picked = (on ? a : b) + 1;
  const product = (a + b) * (a - b);
  return <p>{minus}/{String(neither)}/{picked}/{product}</p>;
}
export const FIXTURE_ENTRYPOINT = { fn: Sums, params: [{ a: 1, b: 2, on: true }], sequentialRenders: [{ a: 1, b: 2, on: true }, { a: 3, b: 2, on: true }, { a: 3, b: 5, on: false }] };
