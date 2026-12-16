// Planted violations: each line below must be reported by oxlint.v22.json (see oxlint-config.test.ts).
export function shadow(value: number): number {
  const inner = (value: number): number => value + 1;
  return inner(value);
}
export function ternary(n: number): string {
  return n > 1 ? 'big' : n > 0 ? 'small' : 'zero';
}
export function params(a: number, b: number, c: number, d: number, e: number, f: number): number {
  return a + b + c + d + e + f;
}
export async function loop(ids: readonly string[], load: (id: string) => Promise<string>): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) out.push(await load(id));
  return out;
}
export function parse(s: string): number {
  return parseInt(s);
}
export function bits(n: number): number {
  return n | 0;
}
export function sortInPlace(xs: number[]): number[] {
  return xs.sort((a, b) => a - b);
}
export function reverseInPlace(xs: number[]): number[] {
  return xs.reverse();
}
export function fail(): never {
  throw 'boom';
}
export function same(n: number): boolean {
  return n === n;
}
