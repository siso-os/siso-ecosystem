import { parseJson } from '../contract/contract.api.ts';
export const lower = 'lower-is-better';
export const higher = 'higher-is-better';
export type Polarity = typeof lower | typeof higher;
export const units = ['ms', '%', 'tokens', 'score/100', 'count', 'GiB', 'ratio', 'GB/day', 'GB/boot', 'GBP/day', 's', 'bytes'] as const;
export type Unit = typeof units[number];

export const categories = {
  'inner-loop-speed': { targetMin: 5, unit: 'ms', polarity: lower, floor: 'startup + critical-path input bytes / scan bandwidth' },
  'test-duration': { targetMin: 3, unit: 'ms', polarity: lower, floor: 'max(longest required test, sum(required CPU time) / parallelism)' },
  'token-budget': { targetMin: 4, unit: 'tokens', polarity: lower, floor: 'ceil(required UTF-8 payload bytes / 4) under the bytes/4 estimator' },
  'review-catch-rate': { targetMin: 4, unit: '%', polarity: higher, floor: 'ceiling = 100 * detectable labeled positives / all labeled positives' },
  'code-grader-score': { targetMin: 4, unit: 'score/100', polarity: higher, floor: 'ceiling = min(100, all binding ceilings)' },
  'upgrade-safety': { targetMin: 4, unit: '%', polarity: higher, floor: 'ceiling = 100 * passing required upgrade cases / required cases' },
  'parallel-fleet': { targetMin: 3, unit: 'ms', polarity: lower, floor: 'lease floor = lock critical path + materialized bytes / checkout bandwidth' },
  'self-iteration': { targetMin: 3, unit: 'count', polarity: higher, floor: 'verified count <= completed iterations; reverted count >= 0' },
  'retrieval-precision': { targetMin: 3, unit: '%', polarity: higher, floor: 'ceiling = 100 * answerable labeled queries within budget / labeled queries' },
  'estate-hygiene': { targetMin: 4, unit: 'count', polarity: lower, floor: 'required source lines; free GiB <= volume capacity in GiB' },
} as const;

export const infraCategories = {
  'network-bandwidth': { targetMin: 3, unit: 'GB/day', polarity: lower, floor: 'delta-only artifact sync bytes / link bandwidth; zero redundant pulls' },
  'ci-flow-and-cache': { targetMin: 6, unit: 'ms', polarity: lower, floor: 'zero settle wait + cache hit on unchanged inputs + fast local pre-push gate' },
  'conflict-magnets': { targetMin: 5, unit: 'bytes', polarity: lower, floor: 'sharded append-only registries (0 B monolith) + scoped impact triggers' },
} as const;

export const allCategories = { ...categories, ...infraCategories } as const;

export type Category = keyof typeof categories;
export type InfraCategory = keyof typeof infraCategories;
export type RatchetCategory = keyof typeof allCategories;
export const categoryIds = Object.keys(categories) as Category[];
export const allCategoryIds = Object.keys(allCategories) as RatchetCategory[];
export const isCategory = (x: unknown): x is Category => typeof x === 'string' && Object.hasOwn(categories, x);
export const isRatchetCategory = (x: unknown): x is RatchetCategory => typeof x === 'string' && Object.hasOwn(allCategories, x);

export type TelemetrySource = 'spend' | 'checks' | 'truth';
export interface TelemetryRecipe {
  readonly kind: 'telemetry';
  readonly source: TelemetrySource;
  readonly metric: string;
}

export type Recipe =
  | { kind: 'command'; argv: string[]; metric: string }
  | { kind: 'file'; paths: string[]; metric: string }
  | { kind: 'receipt'; metric: string }
  | { kind: 'disk' }
  | { kind: 'loc' }
  | { kind: 'missing'; reason: string };

export type RatchetRecipe = Recipe | TelemetryRecipe;

export interface Probe {
  id: string; category: Category; unit: Unit; polarity: Polarity; recipe: Recipe;
}

export interface Manifest {
  schema: 'siso.bench-auto-manifest/2'; categories: typeof categories; probes: Probe[];
}

export interface Reading {
  id: string; category: Category; unit: Unit; polarity: Polarity; scope: string;
  status: 'MEASURED' | 'UNMEASURED' | 'FAILED'; value: number | null; exitCode: number | null; detail: string; samples: number[];
}

export const object = (x: unknown): x is Record<string, unknown> => x === null ? false : typeof x === 'object' && Array.isArray(x) === false;
export const list = (x: unknown): unknown[] => {
  if (Array.isArray(x)) return x;
  throw new Error('expected an array');
};
export const number = (x: unknown): number => {
  if (typeof x === 'number' && Number.isFinite(x)) return x;
  throw new Error('expected a finite number');
};
export const count = (x: unknown): number => {
  const n = number(x);
  if (Number.isSafeInteger(n) && n >= 0) return n;
  throw new Error('expected a nonnegative integer');
};
export const percentage = (part: unknown, total: unknown): number => {
  const a = count(part);
  const b = count(total);
  if (b > 0 && a <= b) return 100 * a / b;
  throw new Error('invalid or empty denominator');
};
export const parsed = (s: string): unknown => parseJson(s);
