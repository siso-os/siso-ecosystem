// The airtime package door: Wi-Fi bufferbloat governance, runaway-loop circuit breaking,
// 1000x delta-gated transfers, git fetch coalescing, grading, shaper planning, and live probes.
export {
  kbps,
  micros,
  parseKbps,
  parseMicros,
  parseRttMs,
  rttMs,
} from './types.core.ts';
export type {
  AirtimeBrand,
  BlameVerdict,
  BufferbloatGrade,
  CongestionSource,
  HostOs,
  Kbps,
  LinkMedia,
  Micros,
  MonotonicMs,
  Parsed,
  RttMs,
} from './types.core.ts';

export {
  LAPTOP_DOWNLOAD_PRESET,
  LAPTOP_UPLOAD_PRESET,
  MINI_WIFI_DOWNLOAD_PRESET,
  computeDoubleHopLanCapKbps,
  createGovernorState,
  stepGovernor,
} from './governor.core.ts';
export type {
  DoubleHopAirtimeInput,
  GovernorConfig,
  GovernorSample,
  GovernorState,
  GovernorStepResult,
} from './governor.core.ts';

export {
  DEFAULT_BREAKER_CONFIG,
  checkAdmission,
  createBreakerState,
  isBotBlockFingerprint,
  recordBreakerEvent,
} from './breaker.core.ts';
export type {
  AdmissionDecision,
  BreakerConfig,
  BreakerEvent,
  BreakerPhase,
  BreakerState,
  TripReason,
} from './breaker.core.ts';

export { fingerprintManifest, planDeltaTransfer } from './delta-gate.core.ts';
export type { DeltaTransferOptions, DeltaTransferPlan, ManifestEntry } from './delta-gate.core.ts';

export {
  buildMirrorClonePlan,
  coalesceKey,
  completeGitFetch,
  createCoalesceState,
  normalizeRemoteUrl,
  planGitFetch,
} from './git-coalesce.core.ts';
export type { CoalesceDecision, CoalesceEntry, CoalesceState, MirrorClonePlan } from './git-coalesce.core.ts';

export {
  gradeBufferbloat,
  judgeIncident,
  parseNetlogLine,
  percentile,
  summarizeLatencies,
} from './grade.core.ts';
export type {
  BufferbloatReport,
  IncidentJudgment,
  LatencySummary,
  NetlogSample,
} from './grade.core.ts';

export {
  buildLinuxShaperPlan,
  buildMacShaperPlan,
  defaultLaptopShaperSpec,
  defaultMiniShaperSpec,
} from './shaper-plan.core.ts';
export type { LinuxShaperSpec, MacShaperSpec, ShaperPlan } from './shaper-plan.core.ts';

export { GITHUB_WIFI_CATALOG, filterCatalog } from './catalog.core.ts';
export type { ResearchTool, ToolCategory } from './catalog.core.ts';

export {
  DEFAULT_WATCHDOG_THRESHOLDS,
  evaluateFleetHealth,
} from './watchdog.core.ts';
export type {
  ProcessTelemetry,
  WatchdogAction,
  WatchdogFinding,
  WatchdogReport,
  WatchdogSeverity,
  WatchdogThresholds,
} from './watchdog.core.ts';

export {
  DEFAULT_QUOTA_THRESHOLDS,
  assessApiQuota,
  planDiskFloorBackoff,
} from './quota.core.ts';
export type {
  ApiBucketSnapshot,
  ApiQuotaAssessment,
  DiskFloorDecision,
  QuotaHealth,
  QuotaPolicy,
  QuotaThresholds,
} from './quota.core.ts';

export {
  classifyGuardError,
  createGuardState,
  evaluateGuardPreflight,
  recordGuardResult,
  recordGuardSkip,
} from './guard.core.ts';
export type {
  GuardDecisionKind,
  GuardErrorClass,
  GuardPreflightDecision,
  GuardPreflightInput,
  GuardState,
} from './guard.core.ts';

export { evaluateInfraAudit } from './audit.core.ts';
export type {
  InfraAuditFinding,
  InfraAuditInput,
  InfraAuditReport,
  InfraFindingCategory,
  InfraSeverity,
  OrphanProcessLeak,
  ResourceHog,
  RunawayLogFile,
} from './audit.core.ts';

export { runBufferbloatBench } from './bench.ts';
export type { BufferbloatBenchResult } from './bench.ts';

export {
  applyLinuxCakeDownloadRate,
  applyLinuxCakeUploadRate,
  auditNetlogFile,
  collectHostProcessTelemetry,
  detectDefaultRoute,
  discoverOrphanLeaks,
  ghApiCached,
  probeGitHubQuota,
  probePingRtts,
  readFreeDiskGib,
  readLinuxRxBytes,
  readLinuxTxBytes,
  reapOrphanPostgres,
  runFleetStatus,
  runFleetWatchdog,
  runGuardedCommand,
  runHostDoctor,
  runInfraAudit,
  runLiveGovernTick,
  syncGitMirror,
} from './probe.ts';
export type {
  ByteCounters,
  DualGovernorState,
  FleetStatusReport,
  GhCachedResult,
  GitHubQuotaReport,
  GuardRunOptions,
  GuardRunResult,
  HostDoctorReport,
  LiveGovernOptions,
  LiveGovernTick,
  MirrorSyncResult,
  NetlogAuditSummary,
  ReapEntry,
} from './probe.ts';
