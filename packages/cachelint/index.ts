// The cache lint's door: everything bin/siso-cache-lint.ts and its tests import.
export { priceDrift } from './drift.ts';
export { bootPrefix, discoverKvLintTargets, importsOf, MAX_IMPORT_DEPTH, surface, walk } from './files.ts';
export type { Surface } from './files.ts';
export { extent, lineOf, maskCode, maskMarkdown, statement } from './mask.ts';
export { parseStackPricing } from './parse.ts';
export type { StackPricing } from './parse.ts';
export { costs, estimateTokens, PRICE_SOURCE, PRICES, TOKEN_FORMULA } from './prices.ts';
export type { Cost, Price } from './prices.ts';
export { costLines, formatKvCacheReport, render } from './report.ts';
export { budget, FIX, isPromptName, lintCode, lintKvPrefixContent, lintMarkdown, MEMORY_BYTES, MEMORY_LINES, SKILL_LINES } from './rules.ts';
export type { Code, Finding, KvCacheFinding, KvKillerKind } from './rules.ts';
import { scan, type CacheLintOptions } from './run.ts';
import { priceDrift } from './drift.ts';
import { costs, PRICE_SOURCE } from './prices.ts';
export { lintKvPrefixRepo } from './run.ts';
export { cacheLintCli } from './cli.ts';

export const runCacheLint = (options: CacheLintOptions) =>
  scan(options, { costs, source: PRICE_SOURCE, drift: priceDrift, strictBudget: true });
export type { CacheLintOptions, CacheLintReport, KvCacheLintOptions, KvCacheLintReport, PrefixCost } from './run.ts';
