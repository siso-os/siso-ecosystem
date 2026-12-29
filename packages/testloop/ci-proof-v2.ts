// Ed25519-signed CI receipt v2 (siso.ci-proof/2): binds treeSha, baseSha, suiteDigest, runnerProfile, utcDay,
// checksBitmap, verdictsHash, engineKid, prRef, prNumber, and nonce, with fail-closed self-edit path lockout.
// Wires existing proof-envelope.ts (Ed25519 keygen/signer/publish gate) and proof-store.ts (localProofStore).
import { createHash, randomBytes, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isRecord, parseJson, readBedrockCi } from '../contract/contract.api.ts';
import { canPublishProof, type CiSigner } from './proof-envelope.ts';
import type { ProofStore } from './proof-store.ts';

export const CI_PROOF_V2_SCHEMA = 'siso.ci-proof/2';

/** Required check bit positions encoded in checksBitmap (hex). */
export const CHECK_BITS = {
  TYPECHECK: 1n << 0n,
  DOCTOR: 1n << 1n,
  TESTS: 1n << 2n,
  MUTANTS: 1n << 3n,
  PROOFS: 1n << 4n,
} as const;

export const ALL_REQUIRED_CHECKS_MASK =
  CHECK_BITS.TYPECHECK | CHECK_BITS.DOCTOR | CHECK_BITS.TESTS | CHECK_BITS.MUTANTS | CHECK_BITS.PROOFS;

export interface CiProofV2Payload {
  readonly schema: typeof CI_PROOF_V2_SCHEMA;
  readonly treeSha: string;
  readonly baseSha: string;
  readonly suiteDigest: string;
  readonly runnerProfile: string;
  readonly utcDay: string;
  readonly checksBitmap: string;
  readonly verdictsHash: string;
  readonly engineKid: string;
  readonly prRef: string;
  readonly prNumber: number;
  readonly nonce: string;
}

export interface CiProofV2Envelope extends CiProofV2Payload {
  readonly sig: string;
}

export interface CiProofV2Expectation {
  readonly treeSha: string;
  readonly baseSha: string;
  readonly suiteDigest: string;
  readonly runnerProfile: string;
  readonly utcDay: string;
  readonly requiredChecksMask: bigint;
  readonly prRef: string;
  readonly prNumber: number;
  readonly changedFiles: readonly string[];
  readonly root?: string;
}

export type VerifyV2FailureReason =
  | 'self-edit-lockout'
  | 'receipt-missing'
  | 'malformed-json'
  | 'not-object'
  | 'bad-schema'
  | 'bad-field-format'
  | 'kid-mismatch'
  | 'invalid-signature'
  | 'tree-sha-mismatch'
  | 'base-sha-mismatch'
  | 'suite-digest-mismatch'
  | 'runner-profile-mismatch'
  | 'pr-ref-mismatch'
  | 'utc-day-expired'
  | 'missing-required-check';

export type VerifyV2Result =
  | { readonly ok: true; readonly envelope: CiProofV2Envelope; readonly elapsedMs: number }
  | { readonly ok: false; readonly reason: VerifyV2FailureReason; readonly detail: string; readonly elapsedMs: number };

export interface GitHubCheckRunPayload {
  readonly name: string;
  readonly head_sha: string;
  readonly status: 'completed';
  readonly conclusion: 'success' | 'failure';
  readonly output: {
    readonly title: string;
    readonly summary: string;
    readonly text: string;
  };
  readonly meta: {
    readonly schema: typeof CI_PROOF_V2_SCHEMA;
    readonly engineKid: string;
    readonly elapsedMs: number;
    readonly reason: 'verified' | VerifyV2FailureReason;
  };
}

const SHA_HEX = /^[a-f0-9]{40}$/;
const DIGEST_HEX = /^[a-f0-9]{64}$/;
const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BITMAP_HEX = /^[a-f0-9]{1,16}$/;
const NONCE_HEX = /^[a-f0-9]{16,64}$/;
const SIG_B64 = /^[A-Za-z0-9+/]{86}==$/;

/** Paths whose modification forces a cold CI run; a cached/pre-signed receipt is NEVER trusted when any matches. */
const SELF_EDIT_LOCKOUT_RE: readonly RegExp[] = [
  /^\.github\/workflows\//,
  /^packages\/testloop\/(?:proof-|ci-proof-|manifest\b)/,
  /^packages\/ci\/proof-/,
  /^bin\/siso-(?:ci-proof-|proof-passport)/,
  /^packages\/truth\//,
  /^packages\/teeth\/workflow-pins(?:\.json|\.ts)$/,
  /^(?:mutants|rules|INVARIANTS|gates\.config)\.json$/,
  /^kit\.lock$/,
  /^bedrock-ci\.json$/,
];

const normalizeRepoPath = (raw: string): string => raw.replaceAll('\\', '/').replace(/^\.\//, '');

/** Returns the first changed path that triggers self-edit lockout, or null if none match. */
export function findSelfEditLockout(changedFiles: readonly string[], root?: string): string | null {
  const extra = root ? readBedrockCi(root)?.proofLockout ?? [] : [];
  for (const raw of changedFiles) {
    const p = normalizeRepoPath(raw);
    if (p.includes('..') || p.startsWith('/')) return raw;
    if (extra.some(path => p === path || p.startsWith(path.endsWith('/') ? path : path + '/'))) return p;
    if (SELF_EDIT_LOCKOUT_RE.some((re) => re.test(p))) return p;
  }
  return null;
}

/** Validate YYYY-MM-DD as a real UTC calendar date (rejects e.g. 2026-02-31). */
export function isValidUtcDay(day: string): boolean {
  if (!UTC_DAY_RE.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

/** Compute deterministic 64-hex lookup key for ProofStore transport. */
export function receiptKeyV2(treeSha: string, suiteDigest: string, runnerProfile: string): string {
  return createHash('sha256')
    .update(`${CI_PROOF_V2_SCHEMA}\0${treeSha}\0${suiteDigest}\0${runnerProfile}`)
    .digest('hex');
}

/** Deterministic SHA-256 digest of a sorted check-verdict table. */
export function hashVerdicts(verdicts: Readonly<Record<string, 'pass' | 'fail'>>): string {
  const entries = Object.entries(verdicts).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/** Canonical ordered JSON tuple signed by Ed25519. */
function canonicalPayloadV2(p: CiProofV2Payload): string {
  return JSON.stringify([
    p.schema,
    p.treeSha,
    p.baseSha,
    p.suiteDigest,
    p.runnerProfile,
    p.utcDay,
    p.checksBitmap,
    p.verdictsHash,
    p.engineKid,
    p.prRef,
    p.prNumber,
    p.nonce,
  ]);
}

/** @deprecated Compatibility fixtures only. New issuers sign a trunk manifest and bind its bytes in a passport. */
export function signCiProofV2(
  input: Omit<CiProofV2Payload, 'schema' | 'nonce'> & { readonly nonce?: string },
  privateKey: KeyObject,
): CiProofV2Envelope {
  const payload: CiProofV2Payload = {
    schema: CI_PROOF_V2_SCHEMA,
    treeSha: input.treeSha,
    baseSha: input.baseSha,
    suiteDigest: input.suiteDigest,
    runnerProfile: input.runnerProfile,
    utcDay: input.utcDay,
    checksBitmap: input.checksBitmap,
    verdictsHash: input.verdictsHash,
    engineKid: input.engineKid,
    prRef: input.prRef,
    prNumber: input.prNumber,
    nonce: input.nonce ?? randomBytes(16).toString('hex'),
  };
  const sig = edSign(null, Buffer.from(canonicalPayloadV2(payload)), privateKey).toString('base64');
  return { ...payload, sig };
}

/** @deprecated Compatibility fixtures only. No public prototype writer. */
export async function storeCiProofV2(
  store: ProofStore,
  envelope: CiProofV2Envelope,
  opts: { readonly env?: NodeJS.ProcessEnv; readonly allowEphemeral?: boolean } = {},
): Promise<{ readonly stored: boolean; readonly key: string; readonly reason: string }> {
  const key = receiptKeyV2(envelope.treeSha, envelope.suiteDigest, envelope.runnerProfile);
  if (!opts.allowEphemeral) {
    const gate = canPublishProof(opts.env ?? process.env);
    if (!gate.allowed) return { stored: false, key, reason: gate.reason };
  }
  const stored = await store.put(key, Buffer.from(`${JSON.stringify(envelope)}\n`));
  return { stored, key, reason: stored ? 'stored' : 'store-write-failed' };
}

/** Verify a serialized siso.ci-proof/2 envelope against expected commit/PR/day/checks/lockout policy and pinned Ed25519 signer. */
export function verifyCiProofV2(
  raw: Buffer | string,
  expected: CiProofV2Expectation,
  signer: CiSigner,
): VerifyV2Result {
  const started = performance.now();
  const fail = (reason: VerifyV2FailureReason, detail: string): VerifyV2Result => ({
    ok: false,
    reason,
    detail,
    elapsedMs: Number((performance.now() - started).toFixed(3)),
  });

  // 1. Self-edit lockout: any change to CI/proof/verifier/gate files forces a cold run regardless of signature.
  const locked = findSelfEditLockout(expected.changedFiles, expected.root);
  if (locked !== null) return fail('self-edit-lockout', `locked path modified: ${locked} (cold CI run required)`);

  // 2. Parse JSON via strict contract boundary.
  let parsed: unknown;
  try {
    parsed = parseJson(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return fail('malformed-json', 'receipt is not valid JSON');
  }
  if (!isRecord(parsed)) return fail('not-object', 'receipt must be a JSON object');
  if (parsed['schema'] !== CI_PROOF_V2_SCHEMA) return fail('bad-schema', `expected ${CI_PROOF_V2_SCHEMA}`);

  const treeSha = typeof parsed['treeSha'] === 'string' ? parsed['treeSha'] : '';
  const baseSha = typeof parsed['baseSha'] === 'string' ? parsed['baseSha'] : '';
  const suiteDigest = typeof parsed['suiteDigest'] === 'string' ? parsed['suiteDigest'] : '';
  const runnerProfile = typeof parsed['runnerProfile'] === 'string' ? parsed['runnerProfile'] : '';
  const utcDay = typeof parsed['utcDay'] === 'string' ? parsed['utcDay'] : '';
  const checksBitmap = typeof parsed['checksBitmap'] === 'string' ? parsed['checksBitmap'] : '';
  const verdictsHash = typeof parsed['verdictsHash'] === 'string' ? parsed['verdictsHash'] : '';
  const engineKid = typeof parsed['engineKid'] === 'string' ? parsed['engineKid'] : '';
  const prRef = typeof parsed['prRef'] === 'string' ? parsed['prRef'] : '';
  const prNumber = typeof parsed['prNumber'] === 'number' ? parsed['prNumber'] : Number.NaN;
  const nonce = typeof parsed['nonce'] === 'string' ? parsed['nonce'] : '';
  const sig = typeof parsed['sig'] === 'string' ? parsed['sig'] : '';

  if (
    !SHA_HEX.test(treeSha) ||
    !SHA_HEX.test(baseSha) ||
    !DIGEST_HEX.test(suiteDigest) ||
    runnerProfile.trim() === '' ||
    !isValidUtcDay(utcDay) ||
    !BITMAP_HEX.test(checksBitmap) ||
    !DIGEST_HEX.test(verdictsHash) ||
    engineKid.trim() === '' ||
    prRef.trim() === '' ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 0 ||
    !NONCE_HEX.test(nonce) ||
    !SIG_B64.test(sig)
  ) {
    return fail('bad-field-format', 'one or more receipt fields failed strict format validation');
  }

  // 3. Key ID check + Ed25519 cryptographic signature verification BEFORE trusting any claim.
  if (engineKid !== signer.kid) return fail('kid-mismatch', `expected kid=${signer.kid}, got ${engineKid}`);
  const payload: CiProofV2Payload = {
    schema: CI_PROOF_V2_SCHEMA,
    treeSha,
    baseSha,
    suiteDigest,
    runnerProfile,
    utcDay,
    checksBitmap,
    verdictsHash,
    engineKid,
    prRef,
    prNumber,
    nonce,
  };
  const validSig = edVerify(null, Buffer.from(canonicalPayloadV2(payload)), signer.publicKey, Buffer.from(sig, 'base64'));
  if (!validSig) return fail('invalid-signature', 'Ed25519 signature verification failed');

  // 4. Content & environment bindings.
  if (treeSha !== expected.treeSha) return fail('tree-sha-mismatch', `expected treeSha=${expected.treeSha}, got ${treeSha}`);
  if (baseSha !== expected.baseSha) return fail('base-sha-mismatch', `expected baseSha=${expected.baseSha}, got ${baseSha}`);
  if (suiteDigest !== expected.suiteDigest) return fail('suite-digest-mismatch', 'suiteDigest does not match current suite inputs');
  if (runnerProfile !== expected.runnerProfile) {
    return fail('runner-profile-mismatch', `expected runnerProfile=${expected.runnerProfile}, got ${runnerProfile}`);
  }

  // 5. PR ref and PR number binding (prevents replay across PRs or refs).
  if (prRef !== expected.prRef || prNumber !== expected.prNumber) {
    return fail('pr-ref-mismatch', `expected ${expected.prRef}#${expected.prNumber}, got ${prRef}#${prNumber}`);
  }

  // 6. Strict same-day UTC freshness.
  if (!isValidUtcDay(expected.utcDay) || utcDay !== expected.utcDay) {
    return fail('utc-day-expired', `expected utcDay=${expected.utcDay}, got ${utcDay}`);
  }

  // 7. Required checks bitmask (every required check bit must be set).
  const presentMask = BigInt(`0x${checksBitmap}`);
  const missingMask = expected.requiredChecksMask & ~presentMask;
  if (missingMask !== 0n) {
    return fail('missing-required-check', `missing required check bits: 0x${missingMask.toString(16)}`);
  }

  return { ok: true, envelope: { ...payload, sig }, elapsedMs: Number((performance.now() - started).toFixed(3)) };
}

/** Prototype GitHub Check-Run verifier: fetches receipt from ProofStore, verifies it, and emits a Check-Run verdict. */
export async function evaluateCheckRunV2(
  store: ProofStore,
  headSha: string,
  expected: CiProofV2Expectation,
  signer: CiSigner,
  overrideKey?: string,
): Promise<{ readonly result: VerifyV2Result; readonly checkRun: GitHubCheckRunPayload }> {
  const started = performance.now();
  const locked = findSelfEditLockout(expected.changedFiles, expected.root);
  let result: VerifyV2Result;
  if (locked !== null) {
    result = {
      ok: false,
      reason: 'self-edit-lockout',
      detail: `locked path modified: ${locked} (cold CI run required)`,
      elapsedMs: Number((performance.now() - started).toFixed(3)),
    };
  } else {
    const key = overrideKey ?? receiptKeyV2(expected.treeSha, expected.suiteDigest, expected.runnerProfile);
    const raw = await store.get(key);
    result = raw === null
      ? { ok: false, reason: 'receipt-missing', detail: `no receipt stored for key ${key}`, elapsedMs: Number((performance.now() - started).toFixed(3)) }
      : verifyCiProofV2(raw, expected, signer);
  }

  const checkRun: GitHubCheckRunPayload = result.ok
    ? {
        name: 'siso-ci-proof-v2',
        head_sha: headSha,
        status: 'completed',
        conclusion: 'success',
        output: {
          title: `CI receipt verified (${result.envelope.engineKid}, ${result.elapsedMs} ms)`,
          summary: `Verified ${CI_PROOF_V2_SCHEMA} receipt for tree ${result.envelope.treeSha.slice(0, 12)} ` +
            `on ${result.envelope.prRef} (#${result.envelope.prNumber}).`,
          text: JSON.stringify({
            treeSha: result.envelope.treeSha,
            utcDay: result.envelope.utcDay,
            checksBitmap: `0x${result.envelope.checksBitmap}`,
            verdictsHash: result.envelope.verdictsHash,
            elapsedMs: result.elapsedMs,
          }),
        },
        meta: { schema: CI_PROOF_V2_SCHEMA, engineKid: signer.kid, elapsedMs: result.elapsedMs, reason: 'verified' },
      }
    : {
        name: 'siso-ci-proof-v2',
        head_sha: headSha,
        status: 'completed',
        conclusion: 'failure',
        output: {
          title: `CI receipt rejected: ${result.reason} (${result.elapsedMs} ms)`,
          summary: `${result.detail}. Falling back to cold GitHub Actions run.`,
          text: JSON.stringify({ reason: result.reason, detail: result.detail, elapsedMs: result.elapsedMs }),
        },
        meta: { schema: CI_PROOF_V2_SCHEMA, engineKid: signer.kid, elapsedMs: result.elapsedMs, reason: result.reason },
      };

  return { result, checkRun };
}
