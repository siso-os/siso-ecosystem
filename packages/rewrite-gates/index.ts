// Barrel for the rewrite-hardening gate pack: five gates plus the OSS leak scanner that guards the pack itself, the P0
// strangler-seam-first gate, the four v2.2 structural gates (orphan migrations, schema-key alignment, systemd deploy contract, client-route wire)
// and the proof-tier gate (UNIT_ONLY / LOOPBACK_PG16 / LIVE_PROVEN with a live receipt).
export * from './types.ts';
export { listFiles, readTree, DEFAULT_SKIP_DIRS } from './fs-walk.ts';
export type { WalkOptions } from './fs-walk.ts';
export * from './wire-reachability-gate.ts';
export * from './feature-parity-gate.ts';
export * from './non-superuser-pg-gate.ts';
export * from './elite-rules-coverage-gate.ts';
export * from './kit-drift-guard.ts';
export * from './oss-leak-scan.ts';
export * from './proof-tier-gate.ts';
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
export { auditNeatnessDiff, auditNeatnessFiles, parseUnifiedDiff } from './seams/neatness-gate-audit.ts';
export type { CapChange, CapWaiver, DiffFile, NeatnessAuditConfig } from './seams/neatness-gate-audit.ts';
export type { SeamFinding, SeamReport, SeamSeverity, SeamStatus, SourceTree } from './seams/common.ts';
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
export { LeakScanner, saltedSha256 } from './crucible/leak-scanner.ts';
export type {
  LeakEncoding,
  LeakFinding,
  LeakPatternRule,
  LeakScannerOptions,
  LeakScanResult,
  LeakSurface,
  LeakTarget,
  SaltedHashSet,
} from './crucible/leak-scanner.ts';
export { evaluateOracle, stripEchoedInput } from './crucible/oracles.ts';
export type { OracleHeaders, OracleSample, OracleVerdict } from './crucible/oracles.ts';
export { BENIGN_CONTROLS, DEFAULT_PAYLOADS, ORACLE_KINDS } from './crucible/payloads.ts';
export type { CrucibleProbe, OracleKind } from './crucible/payloads.ts';
export {
  checkSsrfUrl,
  escapeCsvField,
  neutralizeCsvCell,
  parseDecimal,
  parseSafeCapability,
  safeParseJson,
} from './crucible/pure-fences.ts';
export type { DecimalOptions } from './crucible/pure-fences.ts';
export {
  generateSchemaSamples,
  sampleBoundaryCases,
  sampleValidFull,
  sampleValidMinimal,
} from './crucible/schema-samples.ts';
export type {
  BoundarySample,
  BoundarySampleKind,
  JsonSchema,
  JsonSchemaType,
  SchemaSampleBundle,
  SchemaSampleOptions,
} from './crucible/schema-samples.ts';
export {
  assertLoopbackBaseUrl,
  collectForbiddenCanaries,
  DEFAULT_DENY_STATUSES,
  DEFAULT_TIMEOUT_MS,
  evaluateAccessResponse,
  runAccessMatrix,
  STANDARD_PRINCIPALS,
} from './crucible/access-matrix.ts';
export type {
  AccessCellResult,
  AccessExpectation,
  AccessMatrixConfig,
  AccessMatrixReport,
  AccessPrincipal,
  AccessRouteSpec,
  AccessViolation,
  AccessViolationCode,
  AllowExpectation,
  DenyExpectation,
  EvaluateAccessInput,
  HttpMethod,
  PolicyDecision,
  SchemaBoundaryCellResult,
  StandardPrincipal,
} from './crucible/access-matrix.ts';
export { checkPublicCopy } from './wi01-runtime-guards.ts';
