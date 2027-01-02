// The host door: read-only probes of the machine a check runs on. Tool lookup and version probes (a missing or
// broken tool is a status, never a silent pass), git reads that never write the index or run hooks, and a light
// TypeScript source walk (strip comments and strings, exports, imports, closures) shared by the lint and mutant tools.
export { askOnce, findHostTool, findOnPath, formatProbe, probeTool } from './tool-probe.ts';
export type { MiseInstall, ToolProbe, ToolStatus } from './tool-probe.ts';
export { keptRun, upwards } from './kept-run.ts';
export type { Said } from './kept-run.ts';
export { askGitHub, type Ask } from './github.ts';
export { checkoutTree, gitRead, revParseCommit, safeRepoPath } from './git-read.ts';
export { importClosures, isSourceTs, lineAt, moduleInfo, stripCode, TEST_FILE, walkTs } from './ts-source.ts';
export type { ModuleInfo } from './ts-source.ts';
export {
  assertSafeSandboxProject, assertSafeSubnet, BOX_PROFILES, buildCloudBoxPlan,
  FENCED_ORG_SEGMENTS, MAX_RUN_DURATION_MAX_MINUTES, MAX_RUN_DURATION_MIN_MINUTES,
} from './cloud-box.ts';
export type { BoxNetworkMode, BoxPlan, BoxPlanOptions, BoxProfile, BoxSize } from './cloud-box.ts';
export {
  DEFAULT_MAX_PREKEY_FILES, DEFAULT_MIN_FREE_BYTES, DEFAULT_PREKEY_GRACE_MS,
  linkSharedCasReadLayer, mergeSlotCasAtomic, pruneDeadPrekeys, SHARED_CAS_READ_LINK, SharedCasError,
} from './shared-cas-layer.ts';
export type {
  MergeSlotCasOptions, MergeSlotCasResult, PruneDeadPrekeysOptions, PruneDeadPrekeysResult,
  SharedCasErrorCode, SharedCasLinkResult,
} from './shared-cas-layer.ts';
export {
  applyLoopRoomGuard, assertLoopRoomAdmissible, DEFAULT_LOOP_RESERVE_BYTES,
  DEFAULT_SHRINK_DEADBAND_BYTES, DEFAULT_SHRINK_HYSTERESIS_BYTES, isSameFilesystem,
  LOOP_BALLAST_FILENAME, LoopRoomGuardError, planLoopRoomGuard,
} from './loop-room-guard.ts';
export type {
  ApplyLoopRoomGuardOptions, LoopRoomGuardAction, LoopRoomGuardErrorCode, LoopRoomGuardInput,
  LoopRoomGuardPlan, LoopRoomGuardReceipt,
} from './loop-room-guard.ts';
export {
  DiskInvariantError, INVARIANTS as DISK_INVARIANTS, executeCleanup, isActiveLock, isSensitiveFile,
  parseCleanupPolicy, planCleanup, systemGit,
} from './disk-invariants.ts';
export type {
  CandidateVerdict, CleanupPolicy, DryRunReceipt, ExecutionReceipt, GitResult, GitRunner,
  InvariantId as DiskInvariantId, PlanOptions, Refusal,
} from './disk-invariants.ts';
export { canonicalDiskFloor, FALLBACK_FLOOR_GIB, probeDisk } from './disk-probe.ts';
export type { DiskFloor, DiskProbe, DiskRun, DiskRunner } from './disk-probe.ts';
export { main as diskMain } from './bin/siso-disk.ts';
export { cloneFixture as cloneFixtureNative, gitGuard as gitGuardNative, hashInputs as hashInputsNative } from './git-guard-native.ts';
export type { GitQuery, HashInputsOptions, InputDigest } from './git-guard-native.ts';
export { findSandboxBinary, probeSandbox, runSandboxed } from './sandbox-native.ts';
export type { SandboxPolicy, SandboxResult } from './sandbox-native.ts';
export { DEFAULT_BURN_RULES, evaluateSlo, SloInputError } from './slo-engine.ts';
export type { BurnRule, BurnVerdict, SloSample, SloSeverity, SloSpec, SloVerdict } from './slo-engine.ts';
export { DutySpecError, isWithinDutyHours } from './duty-hours.ts';
export type { DutySpec, Weekday } from './duty-hours.ts';
export { buildIncidentPacket, INCIDENT_PACKET_SCHEMA, redactIncidentText } from './incident-packet.ts';
export type { IncidentInput, IncidentPacket, IncidentSeverity } from './incident-packet.ts';
export {
  LIVE_AUDIT_SCHEMA, parseLiveAuditManifest, resolveSshTarget,
} from './audit-live-types.ts';
export type {
  AuditFinding, AuditLayer, AuditSeverity, BackupExpectationSpec, EdgeAuditResult, EdgeProbeSnapshot,
  EdgeTargetSpec, EnvDistDriftSpec, HostAuditResult, HostProbeSnapshot, HostTargetSpec, LayerSummary,
  LiveAuditDiff, LiveAuditManifest, LiveAuditReceipt, LogExpectationSpec, LogNoiseEntry, PgExpectationSpec,
  RagStatus, ReleaseDirPolicy, SecurityExpectationSpec, SliceReading, SocketListenerReading, StockAlertHit,
  StockUnitSpec, TimerPolicy, TimerReading,
} from './audit-live-types.ts';
export { redactAuditText, redactEdgeSnapshot, redactHostSnapshot } from './audit-live-redact.ts';
export { diffLiveAuditReceipts, evaluateLiveAudit, formatLiveAuditTable } from './audit-live-eval.ts';
export { collectLiveSnapshots, probeEdgeTarget, probeLiveHost } from './audit-live-probe.ts';
export type { ProbeRuntimeOptions } from './audit-live-probe.ts';
export {
  exitCodeForReceipt, filterManifestByHost, LIVE_AUDIT_USAGE, parseLiveAuditArgs, runLiveAudit, runLiveAuditCli,
} from './audit-live.ts';
export type { LiveAuditCliOptions, LiveAuditDeps } from './audit-live.ts';
export { SAMPLE_LIVE_ESTATE_MANIFEST } from './audit-live.sample.ts';
