// The db package's front door: the grants matrix (pure and live), the PG test harness, the PREPARE check and the wire-protocol typegen.
export { checkMatrix, closure, DEFAULT_TIERS, EXAMPLE_RULES, pgRoleFindings, pgRoleName, revoked } from './grants-matrix-check.ts';
export type { Finding as MatrixFinding, Matrix, RoleDef, Rule as MatrixRule, Tier } from './grants-matrix-check.ts';
export { classifyTx, CLONE_RETRY, cloneWorkerDb, createWorkerDbSql, dropWorkerDbSql, findPgBin, PsqlSession, RollbackHarness, TempCluster, TestScope, TxControlLeakError, workerDbName } from './pg-rollback-harness.ts';
export type { Conn, TxKind } from './pg-rollback-harness.ts';
export { checkQueries, extractFrom, extractQueries, rollbackSafe, sqlstate } from './sql-prepare-check.ts';
export type { CheckReport, Extracted, Failure, RollbackVerdict, SqlSite } from './sql-prepare-check.ts';
export { BUILTIN_ARRAYS, describeQueriesWithPg, emitTypesFromDescriptions, generateTypes, pascal, PG_OID, PgError, PgWire, tsTypeOf } from './sql-typegen.ts';
export type { ColumnDesc, Described, EmitOptions, Emitted, NamedQuery, PgConnect, QueryDesc, QueryFailure, TypeInfo } from './sql-typegen.ts';
export { PgPoolClient, readStamp, restartCluster } from './pg-pool-client.ts';
export type { ClientOptions } from './pg-pool-client.ts';
export { PoolDaemon, initCluster, pgCtl, setInstance } from './pg-pool-daemon.ts';
export type { DaemonOptions } from './pg-pool-daemon.ts';
export {
  encode as encodePoolMsg,
  lineSplitter,
  parseReq as parsePoolReq,
  parseRes as parsePoolRes,
  schemaManifest,
  sockFile,
  stampFile,
  TIERS as POOL_TIERS,
} from './pg-pool-protocol.ts';
export type {
  HealthInfo,
  LeaseInfo,
  MigrationEntry,
  PoolReq,
  PoolRes,
  ReleaseInfo,
  SchemaManifest,
  TemplateHealth,
  Tier as PoolTier,
} from './pg-pool-protocol.ts';
export { checkCompat, formatReport as formatCompatReport, parseManifest as parseCompatManifest, runGate as runSqlCompatGate } from './sql-compat.ts';
export type { CompatFailure, CompatManifest, CompatQuery, CompatReport, GateOptions as CompatGateOptions } from './sql-compat.ts';
export { findPgBin as findPoolPgBin, PgConn, PgError as PgWireError, quoteIdent } from './pg-wire.ts';
export type { PgResult, PgTarget } from './pg-wire.ts';
export { assertNotSuperuser, scanPgSuperuserTests } from './non-superuser-guard.ts';
export { stopWhenGone } from './stop-when-gone.ts';
export { reapPgMarkers, rememberPgMarker } from './pg-markers.ts';
export { cloneSql, clusterArgs, psqlArgs, TemplatePool, templateIdent, templateSql } from './pg-template-pool.ts';
export type { CloneStrategy, PgExec, PgTool, TemplatePoolOptions } from './pg-template-pool.ts';
export type { SuperuserFinding, TestSource } from './non-superuser-guard.ts';
export { checkForUpdateLockSafety, findPgBin as findPg16Tool, pgBinCandidates } from './find-pg-bin.ts';
export type { FindPgBinOptions, LockFinding, LockSafety, PgBinTool } from './find-pg-bin.ts';
export { checkSqlSafety, EPOCH_COLUMN, guardMigration, migrationFiles, PROTECTED as PROTECTED_TABLES, splitSql, SQUAWK_EXCLUDED } from './sql-safety-gate.ts'
export type { SqlFinding, SqlSafetyOptions, SqlSafetyReport } from './sql-safety-gate.ts'
export { findSqlTool, installSqlTools, sqlToolsDir, SQL_TOOLS_INSTALL } from './sql-tools.ts'
export type { SqlToolFound, SqlToolInstaller, SqlToolName } from './sql-tools.ts'
export { onceTableSql, pgOnceStore } from './once-store.ts';
export type { OnceQuery } from './once-store.ts';
export {
  BlockMigrationError, applyPgMigrations, applySqliteMigrations, assertAdditiveMigration,
  migrationSha256, normalizeMigrationSql, pendingSteps, planBlockMigrations, suggestNextVersion,
} from './block-migrations.ts';
export type {
  AdditiveOptions, BlockMigration, MigrationDialect, MigrationErrorCode, MigrationPlan,
  MigrationResult, PendingSteps, PgMigrationClient, PlanOptions, PlannedQuery, PlannedStep,
  RunOptions, SqliteMigrationDb,
} from './block-migrations.ts';
export {
  assertNonSuperuserUrl,
  checkRoleUrl,
  INSUFFICIENT_PRIVILEGE_SQLSTATE,
  isPermissionDeniedSqlstate,
  verifyRoleConformance,
} from './role-conformance.ts';
export type {
  RoleConformanceReport,
  RoleConformanceSpec,
  RoleConformanceViolation,
  RoleConformanceViolationCode,
  RoleProbeResult,
  TableGrantSpec,
  TablePrivilege,
} from './role-conformance.ts';
export { checkSqlNative } from './sqlcheck-native.ts';
export type { NativeSqlOptions, NativeSqlReport, NativeTable } from './sqlcheck-native.ts';
export { cloneDir as clonePgDirNative, startProxy as startPgProxyNative } from './pg-proxy-native.ts';
export type { CloneResult as NativePgCloneResult, NativeProxy, ProxyStats } from './pg-proxy-native.ts';
export { captureSlotBaseline, cleanSlotStamp, FINGERPRINT_SQL, planSlotRecycle, resetSlotContents } from './pg-slot-recycle.ts'
export type { RecyclePlan, SlotBaseline } from './pg-slot-recycle.ts'
export { checkMigrationsKept, checkN1Sql, verifyN1Migrations } from './n1-migrations.ts';
export type { MigrationTree, N1Finding, N1Report, N1Rule, N1Waiver } from './n1-migrations.ts';
export {
  BULK_ANOMALY_SCHEMA,
  buildBulkAnomalySql,
  canonicalPayloadFingerprint,
  detectBulkAnomalies,
  parseMonotonicId,
  parseTimestampMs,
} from './bulk-anomaly-check.ts';
export type {
  BulkAnomalyFinding,
  BulkAnomalyKind,
  BulkAnomalyOptions,
  BulkAnomalyReport,
  BulkAnomalySeverity,
  BulkAnomalySqlQueries,
  BulkAnomalySqlSpec,
  BulkRow,
  ParameterizedSql,
} from './bulk-anomaly-check.ts';
export { runBulkAnomalyCli } from './bin/siso-bulk-anomaly.ts';
export type { BulkAnomalyCliIo } from './bin/siso-bulk-anomaly.ts';
export {
  FAILOVER_DRILL_SCHEMA,
  computeLsnGapBytes,
  evaluateFailoverDrill,
  isSha256Hex,
  parseFailoverDrillInput,
  parsePgLsn,
} from './replication-failover.ts';
export type {
  FailoverDrillChecks,
  FailoverDrillMetrics,
  FailoverDrillReport,
  FailoverPolicy,
  FailoverSeverity,
  FailoverViolation,
  FailoverViolationCode,
  FencingMethod,
  FencingProof,
  ReplicationEngine,
  ReplicationFailoverInput,
  RestoreProofReceipt,
  TableRowParity,
} from './replication-failover.ts';
export {
  DATA_QUALITY_SCHEMA,
  evaluateDataQualityContract,
  isValidIsoDateString,
  parseDataQualityContract,
  parseDataQualityDataset,
} from './data-quality-contracts.ts';
export type {
  ColumnInvariantKind,
  ColumnInvariantRule,
  DataQualityChecks,
  DataQualityContract,
  DataQualityDataset,
  DataQualityReport,
  DataQualitySeverity,
  DataQualityViolation,
  DataQualityViolationCode,
  DataRow,
  ForeignKeyRule,
  FreshnessContract,
  NullRateRule,
  TableSummaryProfile,
  VolumeContract,
} from './data-quality-contracts.ts';
export {
  SYNC_OFFLINE_SCHEMA,
  canonicalStateHash,
  evaluateOfflineSyncTrace,
  parseOfflineSyncTraceInput,
} from './sync-offline-gate.ts';
export type {
  HybridLogicalClock,
  OfflineMutation,
  OfflineSyncChecks,
  OfflineSyncMetrics,
  OfflineSyncPolicy,
  OfflineSyncReport,
  OfflineSyncSeverity,
  OfflineSyncTraceInput,
  OfflineSyncViolation,
  OfflineSyncViolationCode,
  OutboxEntryStatus,
  OutboxQueueEntry,
  OutboxQueueTelemetry,
  ReplayVerificationProof,
  SyncConflictStrategy,
  SyncEntityState,
  SyncMutationOperation,
  SyncMutationResolution,
  SyncScalar,
} from './sync-offline-gate.ts';
export { runDataResilienceCli } from './bin/siso-data-resilience.ts';
export type { DataResilienceCliIo } from './bin/siso-data-resilience.ts';
export { rehearseMigrations } from './rehearsal.ts';
export type { RehearsalOptions, RehearsalReport } from './rehearsal.ts';
export { RehearsalError } from './rehearsal-copy.ts';
export type { RehearsalTarget } from './rehearsal-copy.ts';
export type { RehearsalFinding, TableChange } from './rehearsal.core.ts';
