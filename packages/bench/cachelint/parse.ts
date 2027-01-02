// The cache lint's JSON boundary: STACK-DECISIONS.json's promptCachePricing enters here as plain numbers. Nothing
// else in the package calls JSON.parse. A file without the block (or that does not parse) yields null.
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface StackPricing { readonly read: ReadonlyMap<string, number>; readonly write: ReadonlyMap<string, number> }

const numbers = (v: unknown): Map<string, number> =>
  new Map(isObj(v) ? Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number').toSorted((a, b) => a[0].localeCompare(b[0])) : []);

export function parseStackPricing(text: string): StackPricing | null {
  let v: unknown;
  try {
    v = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  const p = isObj(v) ? v['promptCachePricing'] : null;
  if (!isObj(p)) return null;
  return { read: numbers(p['cacheReadMultiplier']), write: numbers(p['cacheWriteMultiplier']) };
}
