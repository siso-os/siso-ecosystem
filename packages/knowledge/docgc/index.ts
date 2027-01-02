// The doc GC's door: everything bin/siso-doc-gc.ts and its tests import.
export { lifecycle, overCap } from './checks.ts';
export type { Code, Finding } from './checks.ts';
export { unreadCorpus } from './corpus.ts';
export { distillProblem } from './distill.ts';
export { list, parseFrontmatter, scalar } from './frontmatter.ts';
export { FAIL_PCT, growth, WARN_PCT, WINDOW_DAYS } from './growth.ts';
export { ungradedNumbers } from './numbers.ts';
export { BASELINE_SCHEMA, parseBaseline, parsePolicy, readJson } from './parse.ts';
export type { Allow, Policy } from './parse.ts';
export { applyBaseline, entryLine, growsBy, keyOf, loadBaseline, saveBaseline } from './ratchet.ts';
export { render } from './report.ts';
export { checkQuantityLeaks, findNearDuplicates, scanHashedBanList, scanRetiredClaims, validateRetiredClaimsSchema } from './retired-claims.ts';
export type { ClaimFinding, NearDuplicate, QuantityLeak, RetiredClaim } from './retired-claims.ts';
export { runDocGc } from './run.ts';
export type { DocGcOptions, DocGcReport, Stale } from './run.ts';
export { classifier, globRx, markdownFiles, scope } from './scope.ts';
