// Door for siso.ci-proof/2 fast-land gate used by bin/siso-fast-land.ts and external callers.
export {
  CI_FAST_LAND_VERDICT_SCHEMA,
  DEFAULT_SHADOW_AUDIT_RATE,
  evaluateFastLandGate,
  findFastLandLockout,
  sampleColdShadowAudit,
  shadowAuditBucket,
} from './ci-proof-gate.ts';
export type {
  FastLandColdReason,
  FastLandDecision,
  FastLandGateInput,
  FastLandVerdictCode,
  ShadowAuditSample,
} from './ci-proof-gate.ts';
export { ALL_REQUIRED_CHECKS_MASK, CHECK_BITS, receiptKeyV2 } from './ci-proof-v2.ts';
export type { CiProofV2Expectation } from './ci-proof-v2.ts';
export { readCiSigner } from './proof-envelope.ts';
export type { CiSigner } from './proof-envelope.ts';
export { localProofStore, readProofStore } from './proof-store.ts';
export type { ProofStore } from './proof-store.ts';
