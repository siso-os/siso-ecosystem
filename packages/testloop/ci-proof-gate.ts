// Fail-closed CI fast-path gate over siso.ci-proof/2: verifies Ed25519 receipts against git treeSha,
// enforces workflow/teeth/gates self-edit lockout, and applies deterministic cold shadow audit sampling.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CI_PROOF_V2_SCHEMA,
  findSelfEditLockout,
  isValidUtcDay,
  receiptKeyV2,
  verifyCiProofV2,
  type CiProofV2Expectation,
  type VerifyV2FailureReason,
} from './ci-proof-v2.ts';
import type { CiSigner } from './proof-envelope.ts';
import type { ProofStore } from './proof-store.ts';

export const CI_FAST_LAND_VERDICT_SCHEMA = 'siso.fast-land-verdict/1';
export const DEFAULT_SHADOW_AUDIT_RATE = 0.02;

const SHA_HEX = /^[a-f0-9]{40}$/;
const DIGEST_HEX = /^[a-f0-9]{64}$/;
const BASIS_POINTS = 10_000;

/** Additional fast-land self-edit lockout paths beyond ci-proof-v2 core lockouts. */
const FAST_LAND_LOCKOUT_RE: readonly RegExp[] = [
  /^\.github\/workflows\//,
  /^packages\/teeth\//,
  /^packages\/gates\//,
  /^packages\/testloop\/(?:proof-|ci-proof-)/,
  /^bin\/siso-fast-land\.ts$/,
];

export type FastLandColdReason =
  | VerifyV2FailureReason
  | 'shadow-audit'
  | 'signer-missing'
  | 'store-unconfigured'
  | 'invalid-shadow-rate'
  | 'invalid-expectation';

export type FastLandVerdictCode = 'SKIP_VERIFIED' | `RUN_COLD:${FastLandColdReason}`;

export interface ShadowAuditSample {
  readonly rate: number;
  readonly bucketBps: number;
  readonly thresholdBps: number;
  readonly triggered: boolean;
}

export interface FastLandDecision {
  readonly schema: typeof CI_FAST_LAND_VERDICT_SCHEMA;
  readonly verdict: FastLandVerdictCode;
  readonly skipCold: boolean;
  readonly reason: 'verified' | FastLandColdReason;
  readonly detail: string;
  readonly treeSha: string;
  readonly prRef: string;
  readonly prNumber: number;
  readonly utcDay: string;
  readonly shadowAudit: ShadowAuditSample;
  readonly engineKid: string | null;
  readonly elapsedMs: number;
}

export interface FastLandGateInput {
  readonly expected: CiProofV2Expectation;
  readonly signer: CiSigner | null;
  readonly rawReceipt?: Buffer | string | null;
  readonly store?: ProofStore | null;
  /** Fraction of runs forced to cold CI via deterministic hash (default 0.02 = 2%). */
  readonly shadowAuditRate?: number;
}

const normalizePath = (raw: string): string => raw.replaceAll('\\', '/').replace(/^\.\//, '');

/**
 * Returns the first changed path that triggers fast-land self-edit lockout, or null if none match.
 * Always forces cold full CI on .github/workflows/**, packages/teeth/**, packages/gates/**, proof/gate files.
 */
export function findFastLandLockout(changedFiles: readonly string[]): string | null {
  const coreLocked = findSelfEditLockout(changedFiles);
  if (coreLocked !== null) return coreLocked;
  for (const raw of changedFiles) {
    const p = normalizePath(raw);
    if (p.includes('..') || p.startsWith('/')) return raw;
    if (FAST_LAND_LOCKOUT_RE.some((re) => re.test(p))) return p;
  }
  return null;
}

/** Deterministic basis-points bucket in [0, 9999] derived from SHA-256 of the seed string. */
export function shadowAuditBucket(seed: string): number {
  const digest = createHash('sha256').update(seed).digest();
  const value = digest.readUInt32BE(0);
  return value % BASIS_POINTS;
}

/** Deterministically sample whether this commit/PR/day must run cold CI as a shadow audit. */
export function sampleColdShadowAudit(
  input: { readonly treeSha: string; readonly prRef: string; readonly prNumber: number; readonly utcDay: string },
  rate: number = DEFAULT_SHADOW_AUDIT_RATE,
): ShadowAuditSample {
  const seed = `${CI_PROOF_V2_SCHEMA}\0shadow\0${input.treeSha}\0${input.prRef}\0${input.prNumber}\0${input.utcDay}`;
  const bucketBps = shadowAuditBucket(seed);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    return { rate, bucketBps, thresholdBps: BASIS_POINTS, triggered: true };
  }
  const thresholdBps = Math.round(rate * BASIS_POINTS);
  const triggered = thresholdBps > 0 && bucketBps < thresholdBps;
  return { rate, bucketBps, thresholdBps, triggered };
}

/**
 * Fail-closed CI fast-path gate: returns SKIP_VERIFIED ONLY when every lockout, shadow-audit,
 * signer, Ed25519 signature, treeSha/baseSha/suiteDigest/PR/day/bitmap check succeeds.
 */
export async function evaluateFastLandGate(input: FastLandGateInput): Promise<FastLandDecision> {
  const started = performance.now();
  const { expected, signer } = input;
  const rate = input.shadowAuditRate ?? DEFAULT_SHADOW_AUDIT_RATE;
  const shadowAudit = sampleColdShadowAudit(expected, rate);

  const cold = (reason: FastLandColdReason, detail: string): FastLandDecision => ({
    schema: CI_FAST_LAND_VERDICT_SCHEMA,
    verdict: `RUN_COLD:${reason}`,
    skipCold: false,
    reason,
    detail,
    treeSha: expected.treeSha,
    prRef: expected.prRef,
    prNumber: expected.prNumber,
    utcDay: expected.utcDay,
    shadowAudit,
    engineKid: signer?.kid ?? null,
    elapsedMs: Number((performance.now() - started).toFixed(3)),
  });

  // 1. Validate shadow audit rate bounds (fail closed).
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    return cold('invalid-shadow-rate', `shadowAuditRate must be within [0, 1], got ${String(rate)}`);
  }

  // 2. Validate expectation bindings before trusting any input.
  if (
    !SHA_HEX.test(expected.treeSha)
    || !SHA_HEX.test(expected.baseSha)
    || !DIGEST_HEX.test(expected.suiteDigest)
    || expected.runnerProfile.trim() === ''
    || !isValidUtcDay(expected.utcDay)
    || expected.prRef.trim() === ''
    || !Number.isSafeInteger(expected.prNumber)
    || expected.prNumber < 0
    || expected.requiredChecksMask <= 0n
  ) {
    return cold('invalid-expectation', 'one or more gate expectation fields failed strict format validation');
  }

  // 3. Self-edit lockout ALWAYS forces cold full CI regardless of receipt validity.
  const locked = findFastLandLockout(expected.changedFiles);
  if (locked !== null) {
    return cold('self-edit-lockout', `locked path modified: ${locked} (cold full CI required)`);
  }

  // 4. Deterministic cold shadow audit forces periodic full cold verification.
  if (shadowAudit.triggered) {
    return cold(
      'shadow-audit',
      `deterministic shadow audit triggered (bucket ${shadowAudit.bucketBps} < threshold ${shadowAudit.thresholdBps} bps)`,
    );
  }

  // 5. Pinned Ed25519 signer is required.
  if (signer === null) {
    return cold('signer-missing', 'no valid pinned Ed25519 CI signer configured');
  }

  // 6. Resolve serialized receipt bytes (direct file or ProofStore lookup by treeSha+suiteDigest+runnerProfile).
  let raw: Buffer | string | null;
  if (input.rawReceipt !== undefined) {
    raw = input.rawReceipt;
  } else if (input.store) {
    const key = receiptKeyV2(expected.treeSha, expected.suiteDigest, expected.runnerProfile);
    raw = await input.store.get(key);
  } else {
    return cold('store-unconfigured', 'neither --receipt nor ProofStore was configured');
  }

  if (raw === null) {
    return cold('receipt-missing', `no siso.ci-proof/2 receipt found for treeSha=${expected.treeSha}`);
  }

  // 7. Cryptographic + binding verification via merged verifyCiProofV2.
  const verified = verifyCiProofV2(raw, expected, signer);
  if (!verified.ok) {
    return cold(verified.reason, verified.detail);
  }

  return {
    schema: CI_FAST_LAND_VERDICT_SCHEMA,
    verdict: 'SKIP_VERIFIED',
    skipCold: true,
    reason: 'verified',
    detail: `verified ${CI_PROOF_V2_SCHEMA} receipt for tree ${verified.envelope.treeSha.slice(0, 12)} `
      + `on ${verified.envelope.prRef}#${verified.envelope.prNumber}`,
    treeSha: expected.treeSha,
    prRef: expected.prRef,
    prNumber: expected.prNumber,
    utcDay: expected.utcDay,
    shadowAudit,
    engineKid: verified.envelope.engineKid,
    elapsedMs: Number((performance.now() - started).toFixed(3)),
  };
}
