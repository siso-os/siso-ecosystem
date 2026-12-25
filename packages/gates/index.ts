// The gate engine's front door.
export { check, GATE_IDS, runGates } from './engine.ts';
export type { CheckResult, RunResult } from './engine.ts';
export { DEFAULTS, loadConfig, parseConfig } from './config.ts';
export type { EngineConfig } from './config.ts';
export type { Finding, Gate } from './types.ts';
export { formatFinding } from './report.ts';
// gates v2: everything v1 let through, in the same finding shape and one tier (packages/gates/v2).
export { checkWorkflowPhysics, ciPhysicsFindings, checkDaemonParity, DAEMON_POLICY } from './v2/ci-physics.ts';
export { runV2 } from './v2/engine.ts';
export { astGrepOwner, oxOwner } from './v2/lint-owners.ts';
export type { V2Options, V2Result } from './v2/engine.ts';
export { formatFinding as formatV2Finding, tierOf } from './v2/types.ts';
export type { Finding as V2Finding, TierResult } from './v2/types.ts';
// Library entry points a product repo calls directly (one door, never a deep path).
export { loadRepoConfig, ConfigError } from './config.ts';
export type { MigrationDir } from './config.ts';
export { buildFrozenLedger, lintMigration, migrationDirs, statements as sqlStatements } from './gates/migrations-forward.ts';
export type { FrozenLedger, LedgerEntry, LintHit, LintOptions } from './gates/migrations-forward.ts';
export { parseLockList } from './gates/anchor-lock.ts';
export { potetoAudit } from './gates/poteto-audit.ts';
export type { AnchorItem } from './gates/anchor-lock.ts';
export { evaluateLedgerFile, evaluateRuleHygiene, parseLedger, TIER0_PREFIXES } from './rule-hygiene.ts';
export type { HygienePolicy, HygieneReport, RuleEvent, RuleEventKind, RuleHealth, RuleVerdict } from './rule-hygiene.ts';
export { knownMistakes, PROVEN } from './mistakes.ts';
export type { Mistake } from './mistakes.ts';
export { applyHeld, HELD_FILE, heldMain, movedInProblem, tsconfigProblems, validMovedIn } from './held.ts';
export type { MovedIn } from './held.ts';
export { laidAtInit, laidBy, laidPinProblem, provenLaid, readLaid, validLaidPin } from './laid.ts';
export type { Laid, LaidPin } from './laid.ts';
export { checkDiffSize, parseNumstat } from './diff-size.ts';
export type { DiffSizeOptions, DiffSizeReport, DiffStatRow } from './diff-size.ts';
