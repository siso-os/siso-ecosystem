// SISO CI front door: signed proof-store (F05), volatility policy (S12-005), compact telemetry, workflow physics, and unified `siso ci` CLI.
export { CI_VERBS, ciMain } from './cli.ts';
export type { CiCliOptions, CiVerb } from './cli.ts';
export { assessCacheability, canPublishProof, CI_PROOF_SCHEMA, CI_SIGNER_SCHEMA, keygenCiSigner, proofStoreStatus } from './proof-store.ts';
export { readCiSigner, readCiSigningKey, signProofEnvelope, verifyProofEnvelope, VOLATILITY_CLASSES } from './proof-store.ts';
export type { CacheabilityAssessment, CiProofEnvelope, CiProofPayload, CiSigner, ProofStoreStatus, VolatilityClass } from './proof-store.ts';
export { CI_TELEMETRY_SCHEMA, estimateCompactTokens, formatCiTelemetry, formatCompactCheckResult } from '../testloop/index.ts';
export { formatCompactTestResult, telemetryFromCheck, telemetryFromSuite } from '../testloop/index.ts';
export type { CheckStepLike, CiTelemetry } from '../testloop/index.ts';
export { checkWorkflowPhysics, ciPhysicsFindings } from '../gates/index.ts';
export { prBenchMain, replayPrBench, summarizeReplay } from './pr-bench.ts';
export type { FallbackReason, PrBenchReport, ReplayCommit, SeedRecall } from './pr-bench.ts';
export { signManifest, verifyManifest, CI_MANIFEST_SCHEMA } from './proof-store.ts';
export type { ProofStore, ProofAction, ProofActions } from './proof-store.ts';
export { LocalEngine } from './engine.ts';
export type { LocalReport } from './engine.ts';
export type { CiAdapter, CiCommand, CiGraph, CiInput, CiMode, CiPlanner, CiSelection } from './engine.api.ts';
export { planLanes } from './lanes.ts';
export type { LaneChange, LanePlan, LaneConflict, LaneBarrier } from './lanes.ts';
export { assertFresh, assertLocalFresh, listFilesAt, materializeMergeTree, mergeTree, pinMergePair, SHA_RE } from './merge-tree.ts';
export type { MergePair, MergeTreeResult } from './merge-tree.ts';
export { closeOnce, decidePool, livePool, queryPoolLeases, warmDir, warmTypecheckEnv } from './warm.ts';
export type { LivePool, PoolDecision, WarmPoolHandle } from './warm.ts';
export {
  checkDevice, DEFAULT_GIT_MIN, DEFAULT_NODE_MAJOR_MINOR, defaultDoctorSpec,
  deviceEnvHash, DOCTOR_SCHEMA, doctorMain, gitHeadOf, gitVersionCached,
  onPathIn, probeDevice, realDoctorDeps,
} from './doctor.ts';
export type { DoctorDeps, DoctorFacts, DoctorMissing, DoctorSpec, DoctorVerdict } from './doctor.ts';
export { formatParallelReport, parallelMain, parseParallelArgs, runParallelGates, tokenizeCommand } from './fast-gate.ts';
export type { GateTask, GateTaskResult, ParallelSummary } from './fast-gate.ts';
export { barrelsMain, scanWildcardBarrels, wildcardIncreases } from './wildcard-barrel.ts';
export type { WildcardCounts } from './wildcard-barrel.ts';
export { claimOf, describeMigrationCollision, detectMigrationCollisions, migrationsMain } from './migration-guard.ts';
export type { MigrationClaim, MigrationCollision, PrMigrations } from './migration-guard.ts';
export { bisectBatch, createSurgicalRevert, isAncestorCommit, resolveCommitSha, withDetachedWorktree } from './bisect.ts';
export type {
  BisectProbeFn, BisectProbeInput, BisectProbeOutcome, BisectProbePhase,
  BisectProbeRecord, BisectResult, SurgicalRevertOptions, SurgicalRevertResult,
} from './bisect.ts';
export { evaluateLandReadiness, landMain, LOCAL_PROOF_SCHEMA, parseLocalProof } from './land.ts';
export type { LandCheckInput, LandDecision, LocalProofReceipt, PrSnapshot } from './land.ts';
export { landingLine } from './landing-line.ts';
export type { LineAnswer, LineCheck, LineFacts, LineWord, WaitingChange } from './landing-line.ts';
export {
  benchmarkEigReplay, laplaceFailureRate, matchesChangedFiles, orderByEig, scoreEigCandidates,
} from './eig-order.ts';
export type {
  EigCandidate, EigOrderOptions, EigReplayBenchmark, EigReplayCase, EigReplayCaseMetrics, EigScoredCandidate,
} from './eig-order.ts';
export { earlyRedMain, formatEarlyRedReport, parseEarlyRedArgs, runEarlyRed } from './early-red.ts';
export type {
  EarlyRedExecOutcome, EarlyRedExecutor, EarlyRedOptions, EarlyRedSummary,
  EarlyRedTask, EarlyRedTaskResult, EarlyRedTaskStatus, ParsedEarlyRedArgs,
} from './early-red.ts';
export { canonicalJson, generatePassportKeypair, issuePassport, MAX_PASSPORT_BYTES } from './proof-passport.ts';
export { PROOF_PASSPORT_SCHEMA, proofPassportMain, REQUIRED_PROOF_SLOTS, verifyPassport } from './proof-passport.ts';
export type { IssuedPassport, IssuePassportInput, PassportFailReason, PassportKeypair, ProofPassport } from './proof-passport.ts';
export type { ProofPassportCliDeps, ProofPassportPayload, ProofSlots, VerifyPassportOptions, VerifyPassportResult } from './proof-passport.ts';
