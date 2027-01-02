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
export { enforcementOf, knownMistakes, PROVEN } from './mistakes.ts';
export type { Mistake } from './mistakes.ts';
export { checkGraduationReady, findLesson, MIN_GRADUATION_FILES, parseGraduation, parseLesson, readLessons } from './lessons.ts';
export type { Lesson, LessonEnforcement, LessonGraduation, LessonHit, LessonText } from './lessons.ts';
export { applyHeld, HELD_FILE, heldMain, movedInProblem, tsconfigProblems, validMovedIn } from './held.ts';
export type { MovedIn } from './held.ts';
export { publishedReleases, readArrived } from './arrived.ts';
export type { Arrived, Release, Releases } from './arrived.ts';
export { laidAtInit, laidBy, laidPinProblem, provenLaid, readLaid, validLaidPin } from './laid.ts';
export type { Laid, LaidPin } from './laid.ts';
export {
  compareLintCounts, LINT_RATCHET_BASELINE, LINT_RATCHET_SCHEMA, lintRatchetMain, parseCustomGatesJson,
  parseKnipJson, parseLintBaseline, parseLintRatchetArgs, parseOxlintUnix, parseRewriteGatesJson,
  readLintBaseline, runLintRatchet, scopedLintFiles, tallyFindings, tightenLintCounts, TSCONFIG_ERROR_RULE,
} from './lint-ratchet.ts';
export type {
  CommandResult, CommandRunner, LintBaselineDoc, LintCounts, LintExcess, LintFinding, LintRatchetOpts,
  LintTool, LintVerdict, ParsedFindings, RatchetProblem, TightenResult,
} from './lint-ratchet.ts';
export {
  checkCeilingRatchet, checkGitCeilingRatchet, checkLogicalLoc, countLogicalLoc, HARD_LOGICAL_LOC,
  isLogicalLocSource, LOGICAL_LOC_CEILINGS_SCHEMA, logicalLocMain, measureLogicalLocMap, parseCeilingsLiteral,
  readCeilingsFile, scanPgLocks, scanPgLocksText, tightenCeilings, WARN_LOGICAL_LOC, writeCeilingsFile,
} from './gates/logical-loc.ts';
export type {
  CeilingRatchetOptions, LogicalLocFailure, LogicalLocFile, LogicalLocOptions, LogicalLocReport,
  PgLocksFinding, PgLocksOptions, PgLocksReport, TightenCeilingsResult,
} from './gates/logical-loc.ts';
export { describeLeaks, LeakScanner } from './runtime-fences.ts';
export type {
  Canary, LeakAllowance, LeakForm, LeakHit, LeakScannerOptions, LeakSurface, ScannedResponse,
} from './runtime-fences.ts';
export { EgressBlockedError, installLoopbackFence, isLoopbackHost, LOOPBACK_FENCE_PRELOAD } from './loopback-fence.ts';
export type { LoopbackFence, LoopbackFenceOptions } from './loopback-fence.ts';
export {
  DEFAULT_IGNORE_DIRS, DEFAULT_OPS_DIRS, extractLiveCommands, judgeOpsWiring, listRepoFiles,
  OPS_WIRING_SCHEMA, opsWiringMain, parseOpsWiringBaseline, scanOpsWiring,
} from './gates/ops-wiring-guard.ts';
export type {
  OpsWiringBaseline, OpsWiringFinding, OpsWiringJudgement, OpsWiringKind, OpsWiringOptions,
} from './gates/ops-wiring-guard.ts';
export {
  isWildcardCandidateFile, judgeWildcardBarrels, parseWildcardBaseline, scanWildcardBarrels,
  scanWildcardCheckout, WILDCARD_BARREL_SCHEMA, wildcardBarrelMain, wildcardEdgesOf, wildcardIncreases,
} from './gates/wildcard-barrel-gate.ts';
export type {
  WildcardBarrelBaseline, WildcardCounts, WildcardEdge, WildcardJudgement,
} from './gates/wildcard-barrel-gate.ts';
