// Ed25519-signed CI proof envelopes (siso.ci-proof/1): eliminates F05 unsigned cache forgery and enforces PR read-only.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export const CI_PROOF_SCHEMA = 'siso.ci-proof/1';
export const CI_SIGNER_SCHEMA = 'siso.ci-signer/1';

export interface CiProofPayload {
  readonly schema: typeof CI_PROOF_SCHEMA;
  readonly key: string;
  readonly salt: string;
  readonly verdict: 'pass';
  readonly trunkSha: string;
  readonly runId: string;
  readonly kid: string;
}

export interface CiProofEnvelope extends CiProofPayload {
  readonly sig: string;
}

export interface CiSigner {
  readonly kid: string;
  readonly publicKey: KeyObject;
}

const KEY_HEX = /^[a-f0-9]{64}$/;
const SIG_B64 = /^[A-Za-z0-9+/]{86}==$/;

const canonicalPayload = (p: CiProofPayload): string => JSON.stringify([p.schema, p.key, p.salt, p.verdict, p.trunkSha, p.runId, p.kid]);

/** Generate a fresh Ed25519 CI proof signer (separate from docs/proof proof-signer.json). */
export function keygenCiSigner(kid = 'ci-1'): {
  readonly kid: string; readonly privatePem: string; readonly publicKey: KeyObject; readonly signerJson: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const pubB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const signerJson = `${JSON.stringify({ schema: CI_SIGNER_SCHEMA, alg: 'ed25519', kid, publicKey: pubB64 }, null, 2)}\n`;
  return { kid, privatePem, publicKey, signerJson };
}

/** Parse a pinned siso.ci-signer/1 public key file, returning null if missing or malformed. */
export function readCiSigner(file: string): CiSigner | null {
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try { parsed = parseJson(readFileSync(file).toString('utf8')); } catch { return null; }
  if (!isRecord(parsed)) return null;
  if (parsed['schema'] !== CI_SIGNER_SCHEMA || parsed['alg'] !== 'ed25519') return null;
  const kid = typeof parsed['kid'] === 'string' && parsed['kid'].trim() !== '' ? parsed['kid'] : '';
  const pub = typeof parsed['publicKey'] === 'string' ? parsed['publicKey'] : '';
  if (!kid || !pub) return null;
  try { return { kid, publicKey: createPublicKey({ key: Buffer.from(pub, 'base64'), format: 'der', type: 'spki' }) }; } catch { return null; }
}

/** Load the Ed25519 private signing key from SISO_CI_SIGNING_KEY_FILE, or null when unset. */
export function readCiSigningKey(env: NodeJS.ProcessEnv = process.env): KeyObject | null {
  const file = env['SISO_CI_SIGNING_KEY_FILE'];
  if (!file) return null;
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('SISO_CI_SIGNING_KEY_FILE is not an Ed25519 private key');
  return key;
}

/** Enforce F05 trust separation: pull_request and non-trunk refs are strictly read-only. */
export function canPublishProof(env: NodeJS.ProcessEnv = process.env): { readonly allowed: boolean; readonly reason: string } {
  const ev = env['GITHUB_EVENT_NAME'] ?? '';
  if (ev.startsWith('pull_request')) return { allowed: false, reason: 'pr-event-readonly' };
  if (env['SISO_CI_PROOF_WRITE'] === '0' || env['SISO_CI_PROOF_WRITE'] === 'false') return { allowed: false, reason: 'write-disabled' };
  const keyFile = env['SISO_CI_SIGNING_KEY_FILE'] ?? '';
  if (!keyFile) return { allowed: false, reason: 'no-signing-key' };
  const ref = env['GITHUB_REF'] ?? '';
  const allowedRef = env['SISO_CI_TRUNK_REF'] ?? 'refs/heads/main';
  if (env['GITHUB_ACTIONS'] !== 'true') return { allowed: false, reason: 'outside-actions' };
  if (ev !== 'push' && ev !== 'schedule') return { allowed: false, reason: 'event-readonly' };
  if (!ref || ref !== allowedRef) return { allowed: false, reason: 'non-trunk-ref' };
  return { allowed: true, reason: 'trunk-signed' };
}

/** Sign one green unit proof payload into a canonical siso.ci-proof/1 envelope. */
export function signProofEnvelope(input: Omit<CiProofPayload, 'schema'>, privateKey: KeyObject): CiProofEnvelope {
  const payload: CiProofPayload = { schema: CI_PROOF_SCHEMA, ...input };
  const sig = edSign(null, Buffer.from(canonicalPayload(payload)), privateKey).toString('base64');
  return { ...payload, sig };
}

/** Verify a serialized siso.ci-proof/1 envelope against the expected content key and pinned Ed25519 public key. */
export function verifyProofEnvelope(
  raw: Buffer | string,
  expectedKey: string,
  publicKey: KeyObject,
  expectedKid?: string,
): { readonly ok: true; readonly envelope: CiProofEnvelope } | { readonly ok: false; readonly reason: string } {
  if (!KEY_HEX.test(expectedKey)) return { ok: false, reason: 'invalid-expected-key' };
  let parsed: unknown;
  try { parsed = parseJson(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return { ok: false, reason: 'malformed-json' }; }
  if (!isRecord(parsed)) return { ok: false, reason: 'not-object' };
  if (parsed['schema'] !== CI_PROOF_SCHEMA || parsed['verdict'] !== 'pass') return { ok: false, reason: 'bad-schema-or-verdict' };
  const key = typeof parsed['key'] === 'string' ? parsed['key'] : '';
  const salt = typeof parsed['salt'] === 'string' ? parsed['salt'] : '';
  const trunkSha = typeof parsed['trunkSha'] === 'string' ? parsed['trunkSha'] : '';
  const runId = typeof parsed['runId'] === 'string' ? parsed['runId'] : '';
  const kid = typeof parsed['kid'] === 'string' ? parsed['kid'] : '';
  const sig = typeof parsed['sig'] === 'string' ? parsed['sig'] : '';
  if (key !== expectedKey) return { ok: false, reason: 'key-mismatch' };
  if (expectedKid !== undefined && kid !== expectedKid) return { ok: false, reason: 'kid-mismatch' };
  if (!SIG_B64.test(sig)) return { ok: false, reason: 'bad-signature-format' };
  const payload: CiProofPayload = { schema: CI_PROOF_SCHEMA, key, salt, verdict: 'pass', trunkSha, runId, kid };
  const verified = edVerify(null, Buffer.from(canonicalPayload(payload)), publicKey, Buffer.from(sig, 'base64'));
  if (!verified) return { ok: false, reason: 'invalid-signature' };
  return { ok: true, envelope: { ...payload, sig } };
}
