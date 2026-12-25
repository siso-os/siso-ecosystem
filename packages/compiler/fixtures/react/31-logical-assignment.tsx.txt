export function Fill({ a, b }: { a?: number; b?: number }) {
  let x = a;
  x ??= 3;
  let y = b;
  y ||= 4;
  return <p>{x ** 2} {y << 1} {String(10n * 2n)}</p>;
}
export const FIXTURE_ENTRYPOINT = { fn: Fill, params: [{}], sequentialRenders: [{}, { a: 0, b: 0 }, { a: 5, b: 6 }] };
