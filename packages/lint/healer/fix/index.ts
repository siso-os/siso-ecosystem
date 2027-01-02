// The autofix engine's door: the pure planner (packages/lint/healer/fix/autofix.core.ts) and the tree runner. Reach nothing else past it.
export { applyEdits, mask, matchBracket, planFixes, RULE_IDS } from './autofix.core.ts';
export type { Edit, Flag, Plan, RuleId } from './autofix.core.ts';
export { formatReceipt, runAutofix, sourceFiles, writeAtomic } from './autofix.ts';
export type { AutofixFlag, AutofixOptions, AutofixReceipt, FileChange } from './autofix.ts';
