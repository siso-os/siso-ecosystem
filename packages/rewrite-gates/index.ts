// Barrel for the rewrite-hardening gate pack: five gates plus the OSS leak scanner that guards the pack itself, the P0
// strangler-seam-first gate, and the four v2.2 structural gates (orphan migrations, schema-key alignment, systemd deploy contract, client-route wire).
export * from './types.ts';
export { listFiles, readTree, DEFAULT_SKIP_DIRS } from './fs-walk.ts';
export type { WalkOptions } from './fs-walk.ts';
export * from './wire-reachability-gate.ts';
export * from './feature-parity-gate.ts';
export * from './non-superuser-pg-gate.ts';
export * from './elite-rules-coverage-gate.ts';
export * from './kit-drift-guard.ts';
export * from './oss-leak-scan.ts';
export {
  DEFAULT_SYSTEMD_OPTIONS, checkOrphanMigrations, checkOrphanMigrationsAt, checkRouteWire, checkRouteWireAt, checkSchemaKeyAlign,
  checkSchemaKeyAlignAt, checkSystemdContract, checkSystemdContractAt, clientCalls, extractStrings, manifestRoutes, normalizePath,
  parseUnit, schemaFacts, serverRoutes,
} from './v22/gates/index.ts';
export type { ClientCall, OrphanOptions, Route, RouteWireOptions, SchemaAlignOptions, SchemaFacts, SystemdOptions } from './v22/gates/index.ts';
export { evaluateCutoverEvidence, evaluateRestartContinuity } from './cutover-gate.ts';
export * from './wg02-security.ts';
export {
  checkStranglerSeamAt, evaluateStranglerSeam, MAX_OVERRIDE_DAYS, PARITY_KINDS, REWRITE_MANIFEST, REWRITE_OVERRIDE, runnerText, SEAM_KINDS,
} from './strangler-seam-first.ts';
export type { StranglerInput } from './strangler-seam-first.ts';
export type {
  CutoverInput,
  EntryClass,
  GateVerdict,
  ReceiverSample,
  RegistryEntry,
  RestartInput,
  SettingDisposition,
  StepReceipt,
} from './cutover-gate.ts';
export {
  DEFAULT_SEAM_SKIP_DIRS,
  SOURCE_EXTENSIONS,
  dedupeSorted,
  extractSqlLiterals,
  formatSeamReport,
  isSourcePath,
  isTestPath,
  lineOfOffset,
  matchesAnyGlob,
  matchesGlob,
  normalizeRelPath,
  normalizeSqlIdent,
  readSeamTree,
  seamFinding,
  seamReport,
  splitSqlStatements,
  stripCodeComments,
  stripSqlComments,
} from './seams/common.ts';
export type { SeamFinding, SeamReport, SeamSeverity, SeamStatus, SourceTree, SqlLiteral } from './seams/common.ts';
export {
  checkSqlWriterCoverage,
  checkSqlWriterCoverageAt,
  parseSqlSchema,
} from './seams/sql-writer-coverage.ts';
export type {
  ParsedColumn,
  ParsedInsert,
  ParsedSqlFunction,
  ParsedSqlSchema,
  ParsedTable,
  ParsedTrigger,
  ParsedUpdate,
  ParsedView,
  SqlWriterCoverageConfig,
} from './seams/sql-writer-coverage.ts';
export {
  checkEntrypointReachability,
  checkEntrypointReachabilityAt,
  extractExecStartTargets,
  extractImportTargets,
} from './seams/entrypoint-reachability.ts';
export type { EntrypointReachabilityConfig, EntrypointWaiver } from './seams/entrypoint-reachability.ts';
export {
  checkEventQueueCoverage,
  checkEventQueueCoverageAt,
  extractEventFacts,
} from './seams/event-queue-coverage.ts';
export type { EventFacts, EventQueueCoverageConfig } from './seams/event-queue-coverage.ts';
export {
  auditNeatnessDiff,
  auditNeatnessFiles,
  detectCapChanges,
  parseUnifiedDiff,
} from './seams/neatness-gate-audit.ts';
export type { CapChange, CapWaiver, DiffFile, NeatnessAuditConfig } from './seams/neatness-gate-audit.ts';
export { applyScoreCaps, gradeForScore } from './seams/score-caps.ts';
export type {
  AppliedCap,
  OverallSeamStatus,
  ScoreCapInput,
  ScoreCapResult,
  SeamGrade,
  SeamScopeCounts,
} from './seams/score-caps.ts';
