// Fleet velocity & legibility front door: leaf worktree scopes, RAM guard, merge train, map-gen, preflight, sync.
export {
  MAX_LEAF_DELIVERABLES,
  MAX_LEAF_FILES,
  globsOverlap,
  LEAF_SCOPE_FILE,
  matchesAnyGlob,
  parseLeafScope,
  validateNewLeafScope,
} from './scope.ts';
export type { EffortLevel, LeafScope, ScopeViolation } from './scope.ts';
export { gitRun, listActiveLeafScopes, spawnLeafWorktree } from './worktree-spawn.ts';
export type { SpawnLeafOptions } from './worktree-spawn.ts';
export { checkLeafWorktree, guardHeavySuiteRam, MIN_HEAVY_SUITE_RAM_BYTES, readAvailableRamBytes } from './leaf-guard.ts';
export type { LeafGuardResult, RamGuardResult } from './leaf-guard.ts';
export { runFleetTrain } from './fleet-train.ts';
export type { FleetTrainOptions, FleetTrainResult } from './fleet-train.ts';
export { checkOrWriteRepoMap, generateRepoMap, MAP_FILE } from './map-gen.ts';
export { checkDispatchPreflight, DEFAULT_CAPACITY, shellQuote } from './dispatch-preflight.ts';
export type { DispatchCheckInput, ForbiddenModelSeatPair, PreflightIssue, PreflightReport } from './dispatch-preflight.ts';
export {
  appendFleetMetric,
  buildPreCommitHookScript,
  hookFilePath,
  readFleetMetrics,
  recommendedHostTier,
} from './fleet-sync.ts';
export type { FleetMetric, HostTier } from './fleet-sync.ts';
export { collectMetaFragments, overlayPackageMeta } from './meta-fragments.ts';
export type { MetaFragment, PackageMeta } from './meta-fragments.ts';
export {
  checkStatusFreshness,
  corpusIndexOf,
  HOW_TO_UPDATE_CMD,
  runSyncMeta,
  STATUS_FILE,
  STATUS_MAX_BYTES,
  statusOf,
} from './sync-meta.ts';
export type { StatusFreshnessResult } from './sync-meta.ts';
export { formatTaskRoute, formatTaskRouteList, getTaskRoute, runTaskRouteCli, TASK_ROUTES } from './task-router.ts';
export type { TaskRoute } from './task-router.ts';
export { runFastTests, runLocalTry, runShip } from './local-dev.ts';
export { nextVersion, prepareRelease, releaseDue, replaceLockfileVersion, replacePackageVersion, runRelease } from './release.ts';
export type { BumpKind, ReleaseDue } from './release.ts';
export {
  DEFAULT_CONTROL_PATHS, inputsDigestOf, issuePolyglotPassport, MAX_PASSPORT_TTL_MS, POLYGLOT_PASSPORT_SCHEMA, POLYGLOT_RUNTIMES,
  toolchainDigestOf, verifyPolyglotPassport,
} from './polyglot-passport.ts';
export type {
  EcosystemProof, EcosystemRun, ExpectedRuntime, IssuePolyglotInput, PolyglotExpectation, PolyglotPassport, PolyglotPassportPayload,
  PolyglotRefusal, PolyglotRuntime, PolyglotVerdict, RerunReason, RuntimeRerun, SuiteInput, SuiteTest, ToolchainIdentity,
} from './polyglot-passport.ts';
export { partitionIndependentLanes, planSpeculativeBatch, recoverOnFailure, verifyQueueSnapshotFreshness } from './speculative-train.ts';
export type {
  ConflictGraph, Eviction, LanePartition, QueuedPr, RunOutcome, SnapshotReason, SnapshotSource, SnapshotVerdict, TrainLane, TrainMode,
  TrainPlan, TrainRecovery, TrainRun,
} from './speculative-train.ts';
