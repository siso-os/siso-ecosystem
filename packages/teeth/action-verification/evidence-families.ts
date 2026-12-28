import { proof, validId, type VerificationProof } from './solver.ts';

export const EVIDENCE_FAMILIES = Object.freeze([
  'static', 'unit', 'contract', 'mutation', 'privacy', 'perf', 'rollback', 'parity', 'runtime',
] as const);
export type EvidenceFamily = typeof EVIDENCE_FAMILIES[number];
export type EvidenceTier = 1 | 2 | 3 | 4;

interface Subject {
  readonly artifactHash: string;
  readonly environment: string;
  readonly tier: EvidenceTier;
}

export interface EvidencePolicy extends Subject {
  readonly nowMs: number;
  readonly requiredByTier?: Partial<Readonly<Record<EvidenceTier, readonly EvidenceFamily[]>>>;
}

/** A receipt verifier supplies verified, a producer supplies the result and provenance. */
export interface EvidenceReceipt extends Subject {
  readonly family: EvidenceFamily;
  readonly receiptId: string;
  readonly passed: boolean;
  readonly verified: boolean;
  readonly mock: boolean;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

function validTier(tier: number): boolean {
  return Number.isInteger(tier) && tier >= 1 && tier <= 4;
}

function validReceipt(receipt: EvidenceReceipt, policy: EvidencePolicy): boolean {
  return validId(receipt.receiptId) && receipt.verified === true && receipt.passed === true && receipt.mock === false
    && receipt.artifactHash === policy.artifactHash && receipt.environment === policy.environment
    && validTier(receipt.tier) && receipt.tier >= policy.tier
    && Number.isSafeInteger(receipt.issuedAtMs) && Number.isSafeInteger(receipt.expiresAtMs)
    && receipt.issuedAtMs >= 0 && receipt.issuedAtMs <= policy.nowMs && policy.nowMs < receipt.expiresAtMs;
}

/** A tier may narrow coverage. Every supplied receipt still has to pass, including optional safety checks. */
export function admitEvidence(policy: EvidencePolicy, receipts: readonly EvidenceReceipt[]): VerificationProof {
  if (!validTier(policy?.tier) || !validId(policy.environment) || typeof policy.artifactHash !== 'string'
    || !/^[0-9a-f]{64}$/.test(policy.artifactHash) || !Number.isSafeInteger(policy.nowMs) || policy.nowMs < 0) {
    return proof(['policy']);
  }
  const required = policy.requiredByTier?.[policy.tier] ?? EVIDENCE_FAMILIES;
  if (!Array.isArray(required) || !required.length || new Set(required).size !== required.length
    || !required.every(family => EVIDENCE_FAMILIES.includes(family))) return proof(['policy.families']);
  if (!Array.isArray(receipts)) return proof(['receipts']);

  const failures: string[] = [];
  const seen = new Set<EvidenceFamily>();
  const ids = new Map<string, EvidenceFamily>();
  for (const receipt of receipts) {
    if (!EVIDENCE_FAMILIES.includes(receipt?.family)) {
      failures.push('family');
      continue;
    }
    const { family, receiptId } = receipt;
    if (seen.has(family) || !validReceipt(receipt, policy)) failures.push(family);
    const other = ids.get(receiptId);
    if (other !== undefined) failures.push(family, other);
    seen.add(family);
    ids.set(receiptId, family);
  }
  for (const family of required) if (!seen.has(family)) failures.push(family);
  return proof(failures);
}
