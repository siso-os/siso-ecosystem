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
