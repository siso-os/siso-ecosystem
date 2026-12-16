// The one way to declare a signal: layer, number, stable key, what it measures, the bar, and how to fix a miss.
import type { Facts, LayerId, Outcome, Signal } from '../kit/index.ts';

export function def(
  layer: LayerId, n: number, key: string, title: string, target: string, fix: string, run: (f: Facts) => Outcome,
): Signal {
  return { id: `L${layer}.${String(n).padStart(2, '0')}`, key, layer, title, target, fix, run };
}

export const MONEY_WORD = '(?:price|amount|total|fee|balance|cost|subtotal|tax|payout|revenue|cents|minor)';
/** Field names that hold money for sure (`total` and `count` are too often plain counts to call money). */
export const MONEY_FIELD = '(?:price|amount|fee|balance|cost|subtotal|tax|payout|revenue)';
export const CORE_PATH = /(?:^|\/)(?:core|domain|kernel|pure|model|logic)\/|\.(?:core|pure)\.ts$/;
export const SHELL_PATH = /(?:^|\/)(?:bin|scripts?|cli|ops|tools)\//;
export const HTTP_ROUTE = new RegExp([
  /\.(?:get|post|put|patch|delete|route|all)\s*\(\s*['"`]\/|\bcreateServer\s*\(|\bnew\s+Hono\b|\bBun\.serve\b/.source,
  /\bDeno\.serve\b|\b(?:method|req\.method)\s*===?\s*['"](?:GET|POST)['"]/.source,
].join('|'));
