// siso proof-passport (siso.proof-passport/1): compact (<4 KB) Ed25519-signed JSON Proof Passport
// binding a commit SHA + tree digest to all verified check digests with fail-closed verification.
import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { findSelfEditLockout, inputDigester, manifestContext, readCiSigner, verifyManifestV2 } from '../testloop/manifest.api.ts';
import { parseArgs } from 'node:util';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';

export const PROOF_PASSPORT_SCHEMA = 'siso.proof-passport/1';
export const MAX_PASSPORT_BYTES = 4096;
export const REQUIRED_PROOF_SLOTS = [
  'ciProofDigest',
  'formalCoresDigest',
  'edgDigest',
  'visualQaDigest',
  'secretScanDigest',
] as const;

const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export interface ProofSlots {
  readonly ciProofDigest: string;
  readonly formalCoresDigest: string;
  readonly edgDigest: string;
  readonly visualQaDigest: string;
  readonly secretScanDigest: string;
  readonly scarCount: number;
}

export interface ProofPassportPayload {
  readonly schema: typeof PROOF_PASSPORT_SCHEMA;
  readonly commitSha: string;
  readonly treeDigest: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly keyId: string;
  readonly proofs: ProofSlots;
}

export interface ProofPassport {
  readonly payload: ProofPassportPayload;
  readonly payloadSha256: string;
  readonly alg: 'ed25519';
  readonly signature: string;
}

export interface PassportKeypair {
  readonly keyId: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export interface IssuePassportInput {
  readonly commitSha: string;
  readonly treeDigest: string;
  readonly keyId: string;
  readonly ttlSeconds: number;
  readonly proofs: ProofSlots;
  readonly privateKey: string | KeyObject;
  readonly nowMs?: number;
}

export interface IssuedPassport {
  readonly passport: ProofPassport;
  readonly json: string;
  readonly bytes: number;
}

export interface VerifyPassportOptions {
  readonly publicKey: string | KeyObject;
  readonly expectedCommitSha?: string;
  readonly expectedTreeDigest?: string;
  readonly expectedKeyId?: string;
  readonly nowMs?: number;
}

export type PassportFailReason =
  | 'SIZE_EXCEEDED'
  | 'INVALID_SCHEMA'
  | 'MISSING_PROOF_SLOT'
  | 'DIGEST_MISMATCH'
  | 'INVALID_SIGNATURE'
  | 'KEY_MISMATCH'
  | 'COMMIT_MISMATCH'
  | 'TREE_MISMATCH'
  | 'EXPIRED';

export type VerifyPassportResult =
  | { readonly ok: true; readonly bytes: number; readonly payloadSha256: string; readonly payload: ProofPassportPayload }
  | { readonly ok: false; readonly reason: PassportFailReason; readonly detail: string };

/** Deterministic sorted-key JSON canonicalizer (no whitespace, stable across JS runtimes). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).toSorted();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

/** Generate a fresh native Ed25519 keypair in PEM format using node:crypto (zero external deps). */
export function generatePassportKeypair(keyId = 'siso-passport-ed25519'): PassportKeypair {
  if (keyId.trim().length === 0) throw new TypeError('keyId must be non-empty');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { keyId: keyId.trim(), publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function toEd25519PrivateKey(key: string | KeyObject): KeyObject {
  const obj = typeof key === 'string' ? createPrivateKey(key) : key;
  if (obj.asymmetricKeyType !== 'ed25519') throw new TypeError('expected Ed25519 private key');
  return obj;
}

function toEd25519PublicKey(key: string | KeyObject): KeyObject | null {
  try {
    const obj = typeof key === 'string' ? createPublicKey(key) : key;
    return obj.asymmetricKeyType === 'ed25519' ? obj : null;
  } catch {
    return null;
  }
}

function validateProofSlots(raw: unknown): { readonly ok: true; readonly slots: ProofSlots } | { readonly ok: false; readonly detail: string } {
  if (!isRecord(raw)) return { ok: false, detail: 'proofs must be an object' };
  for (const slot of REQUIRED_PROOF_SLOTS) {
    const val = raw[slot];
    if (typeof val !== 'string' || !SHA256_RE.test(val)) {
      return { ok: false, detail: `missing or invalid required proof slot: ${slot}` };
    }
  }
  const scarCount = raw['scarCount'];
  if (typeof scarCount !== 'number' || !Number.isSafeInteger(scarCount) || scarCount < 0) {
    return { ok: false, detail: 'missing or invalid required proof slot: scarCount' };
  }
  return {
    ok: true,
    slots: {
      ciProofDigest: raw['ciProofDigest'] as string,
      formalCoresDigest: raw['formalCoresDigest'] as string,
      edgDigest: raw['edgDigest'] as string,
      visualQaDigest: raw['visualQaDigest'] as string,
      secretScanDigest: raw['secretScanDigest'] as string,
      scarCount,
    },
  };
}

/** Issue a compact (<4 KB) Ed25519-signed siso.proof-passport/1 bundle. */
export function issuePassport(input: IssuePassportInput): IssuedPassport {
  if (!GIT_SHA_RE.test(input.commitSha)) throw new TypeError('commitSha must be a 40- or 64-char lowercase hex SHA');
  if (!GIT_SHA_RE.test(input.treeDigest)) throw new TypeError('treeDigest must be a 40- or 64-char lowercase hex SHA');
  if (input.keyId.trim().length === 0) throw new TypeError('keyId must be non-empty');
  if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds <= 0) {
    throw new TypeError('ttlSeconds must be a positive safe integer');
  }
  const checkedSlots = validateProofSlots(input.proofs);
  if (!checkedSlots.ok) throw new TypeError(checkedSlots.detail);
  const privKey = toEd25519PrivateKey(input.privateKey);
  const nowMs = input.nowMs ?? Date.now();
  const payload: ProofPassportPayload = {
    schema: PROOF_PASSPORT_SCHEMA,
    commitSha: input.commitSha,
    treeDigest: input.treeDigest,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + input.ttlSeconds * 1000).toISOString(),
    keyId: input.keyId.trim(),
    proofs: checkedSlots.slots,
  };
  const canonicalPayload = canonicalJson(payload);
  const payloadSha256 = sha256(canonicalPayload);
  const signature = sign(null, Buffer.from(canonicalPayload, 'utf8'), privKey).toString('base64');
  const passport: ProofPassport = { payload, payloadSha256, alg: 'ed25519', signature };
  const json = canonicalJson(passport);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_PASSPORT_BYTES) {
    throw new RangeError(`passport size ${bytes} B exceeds ${MAX_PASSPORT_BYTES} B limit`);
  }
  return { passport, json, bytes };
}

/** Fail-closed verification of a siso.proof-passport/1 JSON string or object. */
export function verifyPassport(rawOrObj: string | ProofPassport, options: VerifyPassportOptions): VerifyPassportResult {
  const serialized = typeof rawOrObj === 'string' ? rawOrObj : canonicalJson(rawOrObj);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_PASSPORT_BYTES) {
    return { ok: false, reason: 'SIZE_EXCEEDED', detail: `passport ${bytes} B exceeds ${MAX_PASSPORT_BYTES} B limit` };
  }
  let parsed: unknown;
  try {
    parsed = typeof rawOrObj === 'string' ? parseJson(rawOrObj) : rawOrObj;
  } catch (e) {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: `invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!isRecord(parsed) || parsed['alg'] !== 'ed25519' || typeof parsed['payloadSha256'] !== 'string' || typeof parsed['signature'] !== 'string') {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: 'envelope missing alg=ed25519, payloadSha256, or signature' };
  }
  const rawPayload = parsed['payload'];
  if (!isRecord(rawPayload) || rawPayload['schema'] !== PROOF_PASSPORT_SCHEMA) {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: `expected payload.schema=${PROOF_PASSPORT_SCHEMA}` };
  }
  const { commitSha, treeDigest, issuedAt, expiresAt, keyId } = rawPayload;
  const validHeader = typeof commitSha === 'string' && GIT_SHA_RE.test(commitSha)
    && typeof treeDigest === 'string' && GIT_SHA_RE.test(treeDigest)
    && typeof issuedAt === 'string' && typeof expiresAt === 'string'
    && typeof keyId === 'string' && keyId.trim().length > 0;
  if (!validHeader) return { ok: false, reason: 'INVALID_SCHEMA', detail: 'payload missing valid commitSha, treeDigest, timestamps, or keyId' };
  const checkedSlots = validateProofSlots(rawPayload['proofs']);
  if (!checkedSlots.ok) return { ok: false, reason: 'MISSING_PROOF_SLOT', detail: checkedSlots.detail };
  const payload: ProofPassportPayload = {
    schema: PROOF_PASSPORT_SCHEMA,
    commitSha,
    treeDigest,
    issuedAt,
    expiresAt,
    keyId,
    proofs: checkedSlots.slots,
  };
  const canonicalPayload = canonicalJson(payload);
  const expectedDigest = sha256(canonicalPayload);
  if (parsed['payloadSha256'] !== expectedDigest) {
    return { ok: false, reason: 'DIGEST_MISMATCH', detail: 'payloadSha256 does not match canonical payload' };
  }
  const pubKey = toEd25519PublicKey(options.publicKey);
  if (pubKey === null) return { ok: false, reason: 'INVALID_SIGNATURE', detail: 'invalid Ed25519 public key' };
  const sigBytes = Buffer.from(parsed['signature'], 'base64');
  if (sigBytes.length !== 64 || !verify(null, Buffer.from(canonicalPayload, 'utf8'), pubKey, sigBytes)) {
    return { ok: false, reason: 'INVALID_SIGNATURE', detail: 'Ed25519 signature verification failed' };
  }
  if (options.expectedKeyId !== undefined && payload.keyId !== options.expectedKeyId) {
    return { ok: false, reason: 'KEY_MISMATCH', detail: `keyId ${payload.keyId} !== expected ${options.expectedKeyId}` };
  }
  if (options.expectedCommitSha !== undefined && payload.commitSha !== options.expectedCommitSha) {
    return { ok: false, reason: 'COMMIT_MISMATCH', detail: `commitSha ${payload.commitSha} !== expected ${options.expectedCommitSha}` };
  }
  if (options.expectedTreeDigest !== undefined && payload.treeDigest !== options.expectedTreeDigest) {
    return { ok: false, reason: 'TREE_MISMATCH', detail: `treeDigest ${payload.treeDigest} !== expected ${options.expectedTreeDigest}` };
  }
  const issuedMs = Date.parse(payload.issuedAt);
  const expiresMs = Date.parse(payload.expiresAt);
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs || nowMs >= expiresMs) {
    return { ok: false, reason: 'EXPIRED', detail: `passport expired at ${payload.expiresAt}` };
  }
  return { ok: true, bytes, payloadSha256: expectedDigest, payload };
}

export interface ProofPassportCliDeps {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

const USAGE = 'usage: siso-proof-passport.ts --issue|--verify --in FILE [--key PEM] [--pub PEM] [--commit SHA] [--tree SHA] [--out FILE]'
  + ' [--manifest FILE --signer-pub FILE --repo DIR] [--json]\n'
  + '       --verify --strict also needs --pub, --commit, --tree, --manifest, --signer-pub, --repo and --changed-base SHA or --changed-files PATH...\n';

const DAY_MS = 86_400_000;
const STRICT_NEEDS = ['pub', 'commit', 'tree', 'manifest', 'signer-pub', 'repo'] as const;

interface StrictArgs {
  readonly repo: string; readonly commit: string; readonly tree: string;
  readonly changedBase: string | undefined; readonly changedFiles: readonly string[];
}

/** Why the checkout at hand may not lean on a passport, or null. A question git cannot answer is a reason too. */
function strictRefusal(args: StrictArgs): string | null {
  const git = (...argv: string[]): string | null => {
    const r = spawnSync('git', ['--no-optional-locks', '-C', args.repo, ...argv], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 << 20 });
    return r.status === 0 ? r.stdout : null;
  };
  if (git('rev-parse', '--verify', 'HEAD^{commit}')?.trim() !== args.commit) return 'the checkout is not at --commit';
  if (git('rev-parse', '--verify', 'HEAD^{tree}')?.trim() !== args.tree) return '--tree is not the tree of --commit';
  if (git('status', '--porcelain', '--untracked-files=no') !== '') return 'the checkout differs from --commit';
  const changed = [...args.changedFiles];
  if (args.changedBase !== undefined) {
    if (!GIT_SHA_RE.test(args.changedBase)) return '--changed-base must be a full commit SHA';
    const diff = git('diff', '--name-only', '--no-renames', '-z', args.changedBase, args.commit, '--');
    if (diff === null) return 'cannot list what changed since --changed-base';
    changed.push(...diff.split('\0').filter(Boolean));
  }
  const locked = findSelfEditLockout(changed, args.repo);
  return locked === null ? null : `${locked} decides how checks run, so a change to it needs a cold run`;
}

/** CLI entrypoint for bin/siso-proof-passport.ts. */
export function proofPassportMain(argv: readonly string[], deps: ProofPassportCliDeps = {}): number {
  const out = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const err = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      options: {
        issue: { type: 'boolean', default: false }, verify: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false }, strict: { type: 'boolean', default: false },
        'changed-base': { type: 'string' }, 'changed-files': { type: 'string', multiple: true, default: [] }, in: { type: 'string' }, out: { type: 'string' },
        key: { type: 'string' }, pub: { type: 'string' }, commit: { type: 'string' },
        manifest: { type: 'string' }, 'signer-pub': { type: 'string' }, repo: { type: 'string' },
        'manifest-id': { type: 'string' }, 'service-digest': { type: 'string' },
        tree: { type: 'string' }, 'key-id': { type: 'string' }, ttl: { type: 'string' }, now: { type: 'string' },
      },
    });
    const v = parsed.values;
    if (v.issue === v.verify || v.in === undefined) {
      err(USAGE);
      return 2;
    }
    if (!v.strict && (v['changed-base'] !== undefined || v['changed-files'].length > 0)) { err(USAGE); return 2; }
    if (v.strict) {
      const { repo, commit, tree } = v, missing = STRICT_NEEDS.filter((name) => !v[name]);
      if (v.issue || missing.length > 0 || !repo || !commit || !tree || (!v['changed-base'] && v['changed-files'].length === 0)) {
        if (missing.length > 0) err(`--strict needs ${missing.map((name) => `--${name}`).join(', ')}\n`);
        err(USAGE);
        return 2;
      }
      const refusal = strictRefusal({ repo, commit, tree, changedBase: v['changed-base'], changedFiles: v['changed-files'] });
      if (refusal !== null) { err(`siso-proof-passport: cold run: ${refusal}\n`); return 1; }
    }
    const nowMs = v.now !== undefined ? Date.parse(v.now) : undefined;
    let manifestDigest: string | undefined;
    if (v.manifest !== undefined || v['signer-pub'] !== undefined) {
      const signer = readCiSigner(v['signer-pub'] ?? '');
      if (!v.manifest || !signer || !v.commit || !v.tree) { err(USAGE); return 2; }
      const root = v.repo ?? process.cwd(), now = nowMs ?? Date.now();
      const ctx = manifestContext(root, v.commit, new Date(now).toISOString().slice(0, 10), v['service-digest'], v['manifest-id']);
      const raw = readFileSync(v.manifest);
      const plan = verifyManifestV2(raw, signer, ctx, now, inputDigester(root));
      if (!plan?.hits.length || plan.misses.length) { err('invalid, stale or incomplete CI manifest\n'); return 1; }
      manifestDigest = sha256(raw);
    }
    if (v.issue) {
      if (v.key === undefined || v.commit === undefined || v.tree === undefined) {
        err(USAGE);
        return 2;
      }
      const rawSlots = parseJson(readFileSync(v.in, 'utf8'));
      const slots = validateProofSlots(manifestDigest && isRecord(rawSlots) ? { ...rawSlots, ciProofDigest: manifestDigest } : rawSlots);
      if (!slots.ok) throw new TypeError(slots.detail);
      const ttlSeconds = v.ttl !== undefined ? Number(v.ttl) : 3600;
      const issued = issuePassport({
        commitSha: v.commit,
        treeDigest: v.tree,
        keyId: v['key-id'] ?? 'siso-passport-ed25519',
        ttlSeconds,
        proofs: slots.slots,
        privateKey: readFileSync(v.key, 'utf8'),
        ...(nowMs !== undefined ? { nowMs } : {}),
      });
      if (v.out !== undefined) writeFileSync(v.out, `${issued.json}\n`);
      if (v.json) out(`${JSON.stringify({ ok: true, bytes: issued.bytes, payloadSha256: issued.passport.payloadSha256, passport: issued.passport })}\n`);
      else if (v.out === undefined) out(`${issued.json}\n`);
      else out(`siso-proof-passport: issued ${issued.bytes} B (${issued.passport.payloadSha256})\n`);
      return 0;
    }
    if (v.pub === undefined) {
      err(USAGE);
      return 2;
    }
    const rawPassport = readFileSync(v.in, 'utf8');
    const res = verifyPassport(rawPassport, {
      publicKey: readFileSync(v.pub, 'utf8'),
      ...(v.commit !== undefined ? { expectedCommitSha: v.commit } : {}),
      ...(v.tree !== undefined ? { expectedTreeDigest: v.tree } : {}),
      ...(v['key-id'] !== undefined ? { expectedKeyId: v['key-id'] } : {}),
      ...(nowMs !== undefined ? { nowMs } : {}),
    });
    if (manifestDigest && res.ok && res.payload.proofs.ciProofDigest !== manifestDigest) {
      err('CI manifest differs from the passport\n');
      return 1;
    }
    if (v.strict && res.ok) {
      const issued = Date.parse(res.payload.issuedAt);
      if (issued > (nowMs ?? Date.now()) || Date.parse(res.payload.expiresAt) - issued > DAY_MS) {
        err('siso-proof-passport: cold run: the passport is from the future or lasts longer than a day\n');
        return 1;
      }
    }
    if (v.json) out(`${JSON.stringify(res)}\n`);
    else if (res.ok) out(`siso-proof-passport: verified ${res.bytes} B (${res.payloadSha256})\n`);
    else err(`siso-proof-passport: ${res.reason}: ${res.detail}\n`);
    return res.ok ? 0 : 1;
  } catch (e) {
    err(`siso-proof-passport: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
