// Clean twin of bad.ts: oxlint.v22.json must report nothing here.
export function shadowFree(value: number): number {
  const inner = (v: number): number => v + 1;
  return inner(value);
}
export function ternary(n: number): string {
  if (n > 1) return 'big';
  return n > 0 ? 'small' : 'zero';
}
export function params(input: { readonly a: number; readonly b: number; readonly c: number }): number {
  return input.a + input.b + input.c;
}
export async function batch(ids: readonly string[], load: (id: string) => Promise<string>): Promise<string[]> {
  return Promise.all(ids.map(async (id) => load(id)));
}
export function parse(s: string): number {
  return Number.parseInt(s, 10);
}
export function sorted(xs: readonly number[]): number[] {
  return xs.toSorted((a, b) => a - b);
}
export function reversed(xs: readonly number[]): number[] {
  return xs.toReversed();
}
export function fail(): never {
  throw new Error('boom');
}
