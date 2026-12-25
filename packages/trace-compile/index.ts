// Mine trace dependencies and compile fully determined workflows to sealed JavaScript.
export { mineDefUse } from './def-use.ts';
export type { Args, Argument, Binding, Effect, Evidence, Node, TraceStep, Value } from './def-use.ts';
export { compileTrace } from './compiler.ts';
export type { BranchCoverage, CompileOptions } from './compiler.ts';
export { isSafeRelativePath, lockTrace, matchPathGlob, replaySpell, TRACE_LOCK_SCHEMA, traceLockMain, verifySpell } from './trace-lock.ts';
export type {
  AllowedPaths, LockedStep, LockResult, ParamSchemaEntry, ParamType, ReplayOptions, ReplayResult,
  SpellManifest, StepRunner, StepRunOutcome, StepRunRequest, TraceLockCliDeps, TraceLockOptions,
  VerifySpellOptions, VerifySpellResult,
} from './trace-lock.ts';
