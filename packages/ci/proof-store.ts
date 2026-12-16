// Signed CI proof-store trust policy (F05) and volatility classification (S12-005).
import { canPublishProof, readCiSigner, readProofStore } from '../testloop/index.ts';
export { canPublishProof, CI_PROOF_SCHEMA, CI_SIGNER_SCHEMA, keygenCiSigner, readCiSigner, readCiSigningKey } from '../testloop/index.ts';
export { signProofEnvelope, verifyProofEnvelope } from '../testloop/index.ts';
export type { CiProofEnvelope, CiProofPayload, CiSigner } from '../testloop/index.ts';

export { assessCacheability, VOLATILITY_CLASSES, signManifest, verifyManifest, CI_MANIFEST_SCHEMA } from '../testloop/index.ts';
export type { CacheabilityAssessment, VolatilityClass, ProofStore, ProofAction, ProofActions } from '../testloop/index.ts';
export interface ProofStoreStatus {
  readonly mode: 'disabled' | 'read-only' | 'trunk-read-write';
  readonly hasRemote: boolean;
  readonly hasPublicKey: boolean;
  readonly canPublish: boolean;
  readonly publishReason: string;
}

/** Report exact proof-store read/write trust posture for the current CI or local environment. */
export function proofStoreStatus(env: NodeJS.ProcessEnv = process.env): ProofStoreStatus {
  const hasRemote = readProofStore(env) !== null;
  const hasPublicKey = readCiSigner(env['SISO_CI_SIGNER_PUB_FILE'] ?? '') !== null;
  const pub = canPublishProof(env);
  const mode = !hasRemote || !hasPublicKey ? 'disabled' : pub.allowed ? 'trunk-read-write' : 'read-only';
  return { mode, hasRemote, hasPublicKey, canPublish: pub.allowed, publishReason: pub.reason };
}
