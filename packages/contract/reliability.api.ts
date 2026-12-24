// The contract's reliability door: one wide event per unit of work, one retry layer with a token budget, write caps and
// the idempotency ledger, and the generation fence. Kept out of index.ts so its twelve names stay twelve.
export { WIDE_EVENT_LIMITS, WideEvent, withWideEvent } from './wide-event.ts';
export type { FieldValue, Outcome, WideEventOptions, WideEventRecord } from './wide-event.ts';
export { AWS_STANDARD_BUDGET, RetryBudget, fullJitter, insideRetry, retry } from './retry-budget.ts';
export type { BudgetSpec, FailureKind, RetryOptions } from './retry-budget.ts';
export { IdempotencyLedger, WriteCaps, canonicalJson } from './write-guard.ts';
export type { VerbKind, VerbSpec } from './write-guard.ts';
export { doOnce } from './do-once.ts';
export type { Ask, Idempotent, Keep, Lost, OnceStore, Taken, Unkept } from './do-once.ts';
export { ONCE_TABLE_SQLITE, forgetOnce, onceHere, sqliteOnceStore } from './once-sqlite.ts';
export type { AskHere, OnceRun } from './once-sqlite.ts';
export { GenerationFence, checkFence } from './generation-fence.ts';
export type { Generational } from './generation-fence.ts';
