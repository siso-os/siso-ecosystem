import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson, sha256 } from '../contract/contract.api.ts';
import {
  canonicalJson, generatePassportKeypair, issuePassport, MAX_PASSPORT_BYTES, PROOF_PASSPORT_SCHEMA,
  proofPassportMain, REQUIRED_PROOF_SLOTS, verifyPassport, type ProofPassport, type ProofSlots,
} from './proof-passport.ts';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const TREE_A = 'c'.repeat(64);
const TREE_B = 'd'.repeat(64);
const NOW_MS = Date.parse('2026-12-25T12:00:00.000Z');

const VALID_SLOTS: ProofSlots = {
  ciProofDigest: '1'.repeat(64),
  formalCoresDigest: '2'.repeat(64),
  edgDigest: '3'.repeat(64),
  visualQaDigest: '4'.repeat(64),
  secretScanDigest: '5'.repeat(64),
  scarCount: 42,
};

test('issuePassport emits a compact <4 KB canonical Ed25519-signed passport and verifyPassport accepts it', () => {
  const keys = generatePassportKeypair('ci-key-1');
  assert.equal(keys.keyId, 'ci-key-1');
  assert.throws(() => generatePassportKeypair('   '), /keyId/);

  const issued = issuePassport({
    commitSha: COMMIT_A,
    treeDigest: TREE_A,
    keyId: '  ci-key-1  ',
    ttlSeconds: 600,
    proofs: VALID_SLOTS,
    privateKey: keys.privateKeyPem,
    nowMs: NOW_MS,
  });

  assert.equal(issued.passport.payload.schema, PROOF_PASSPORT_SCHEMA);
  assert.equal(issued.passport.alg, 'ed25519');
  assert.equal(issued.passport.payload.keyId, 'ci-key-1');
  assert.equal(issued.passport.payload.issuedAt, '2026-12-25T12:00:00.000Z');
  assert.equal(issued.passport.payload.expiresAt, '2026-12-25T12:10:00.000Z');
  assert.ok(issued.bytes > 0 && issued.bytes <= MAX_PASSPORT_BYTES);
  assert.equal(issued.bytes, Buffer.byteLength(issued.json, 'utf8'));
  assert.equal(issued.passport.payloadSha256, sha256(canonicalJson(issued.passport.payload)));
  assert.equal(canonicalJson({ b: [2, 1], a: null }), '{"a":null,"b":[2,1]}');

  // Verify both raw JSON string and parsed object
  const okStr = verifyPassport(issued.json, {
    publicKey: keys.publicKeyPem,
    expectedCommitSha: COMMIT_A,
    expectedTreeDigest: TREE_A,
    expectedKeyId: 'ci-key-1',
    nowMs: NOW_MS + 599_000,
  });
  assert.equal(okStr.ok, true);
  assert.equal(okStr.bytes, issued.bytes);
  assert.equal(okStr.payloadSha256, issued.passport.payloadSha256);
  assert.deepEqual(okStr.payload.proofs, VALID_SLOTS);

  const okObj = verifyPassport(issued.passport, {
    publicKey: keys.publicKeyPem,
    nowMs: NOW_MS,
  });
  assert.equal(okObj.ok, true);
});

test('issuePassport rejects bad inputs, non-Ed25519 keys, and oversized payloads fail-closed', () => {
  const keys = generatePassportKeypair();
  const base = {
    commitSha: COMMIT_A,
    treeDigest: TREE_A,
    keyId: 'k',
    ttlSeconds: 60,
    proofs: VALID_SLOTS,
    privateKey: keys.privateKeyPem,
  };
  assert.throws(() => issuePassport({ ...base, commitSha: 'bad' }), /commitSha/);
  assert.throws(() => issuePassport({ ...base, treeDigest: 'bad' }), /treeDigest/);
  assert.throws(() => issuePassport({ ...base, keyId: ' ' }), /keyId/);
  assert.throws(() => issuePassport({ ...base, ttlSeconds: 0 }), /ttlSeconds/);
  assert.throws(() => issuePassport({ ...base, proofs: { ...VALID_SLOTS, scarCount: -1 } }), /scarCount/);
  assert.throws(() => issuePassport({ ...base, proofs: { ...VALID_SLOTS, edgDigest: 'short' } }), /edgDigest/);

  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(() => issuePassport({
    commitSha: COMMIT_A, treeDigest: TREE_A, keyId: 'k', ttlSeconds: 60, proofs: VALID_SLOTS, privateKey: rsa.privateKey,
  }), /Ed25519/);

  assert.throws(() => issuePassport({
    commitSha: COMMIT_A, treeDigest: TREE_A, keyId: 'x'.repeat(MAX_PASSPORT_BYTES), ttlSeconds: 60, proofs: VALID_SLOTS, privateKey: keys.privateKeyPem,
  }), /exceeds 4096 B/);
});

test('planted violations: size > 4096 B, expired TTL, wrong commit/tree/key, tamper, bad signature, missing slots', () => {
  const keys = generatePassportKeypair('k-good');
  const otherKeys = generatePassportKeypair('k-other');
  const issued = issuePassport({
    commitSha: COMMIT_A,
    treeDigest: TREE_A,
    keyId: 'k-good',
    ttlSeconds: 300,
    proofs: VALID_SLOTS,
    privateKey: keys.privateKeyPem,
    nowMs: NOW_MS,
  });

  // 1. Size > 4,096 B
  const huge = `${issued.json}${' '.repeat(MAX_PASSPORT_BYTES)}`;
  const rSize = verifyPassport(huge, { publicKey: keys.publicKeyPem, nowMs: NOW_MS });
  assert.equal(rSize.ok, false);
  assert.equal(rSize.reason, 'SIZE_EXCEEDED');

  const expectFail = (raw: string | ProofPassport, opts: Parameters<typeof verifyPassport>[1], reason: string): void => {
    const res = verifyPassport(raw, opts);
    assert.equal(res.ok, false);
    assert.equal(res.reason, reason);
  };

  // 2. Invalid JSON & schema
  expectFail('{not-json', { publicKey: keys.publicKeyPem }, 'INVALID_SCHEMA');
  expectFail('{"alg":"rs256"}', { publicKey: keys.publicKeyPem }, 'INVALID_SCHEMA');
  const withPayload = (patch: Record<string, unknown>): string =>
    JSON.stringify({ ...issued.passport, payload: { ...issued.passport.payload, ...patch } });
  expectFail(withPayload({ schema: 'other/1' }), { publicKey: keys.publicKeyPem }, 'INVALID_SCHEMA');
  expectFail(withPayload({ commitSha: 'bad' }), { publicKey: keys.publicKeyPem }, 'INVALID_SCHEMA');
  expectFail(withPayload({ proofs: null }), { publicKey: keys.publicKeyPem }, 'MISSING_PROOF_SLOT');

  // 3. Missing every single required proof slot & scarCount
  for (const slot of REQUIRED_PROOF_SLOTS) {
    const brokenProofs = { ...VALID_SLOTS, [slot]: '' };
    const rSlot = verifyPassport(JSON.stringify({
      ...issued.passport,
      payload: { ...issued.passport.payload, proofs: brokenProofs },
    }), { publicKey: keys.publicKeyPem, nowMs: NOW_MS });
    assert.equal(rSlot.ok, false);
    assert.equal(rSlot.reason, 'MISSING_PROOF_SLOT');
    assert.match(rSlot.detail, new RegExp(slot));
  }
  const rScar = verifyPassport(JSON.stringify({
    ...issued.passport,
    payload: { ...issued.passport.payload, proofs: { ...VALID_SLOTS, scarCount: -2 } },
  }), { publicKey: keys.publicKeyPem, nowMs: NOW_MS });
  assert.equal(rScar.ok, false);
  assert.equal(rScar.reason, 'MISSING_PROOF_SLOT');

  // 4. Tampered field (without recomputing digest) -> DIGEST_MISMATCH
  const tamperedField: ProofPassport = {
    ...issued.passport,
    payload: { ...issued.passport.payload, proofs: { ...VALID_SLOTS, scarCount: 999 } },
  };
  const rTamper = verifyPassport(tamperedField, { publicKey: keys.publicKeyPem, nowMs: NOW_MS });
  assert.equal(rTamper.ok, false);
  assert.equal(rTamper.reason, 'DIGEST_MISMATCH');

  // 5. Tampered field + recomputed digest (without private key) -> INVALID_SIGNATURE
  const tamperedWithDigest: ProofPassport = {
    ...tamperedField,
    payloadSha256: sha256(canonicalJson(tamperedField.payload)),
  };
  const rBadSig = verifyPassport(tamperedWithDigest, { publicKey: keys.publicKeyPem, nowMs: NOW_MS });
  assert.equal(rBadSig.ok, false);
  assert.equal(rBadSig.reason, 'INVALID_SIGNATURE');

  // 6. Wrong public key, malformed public key, non-Ed25519 key, truncated signature
  expectFail(issued.json, { publicKey: otherKeys.publicKeyPem, nowMs: NOW_MS }, 'INVALID_SIGNATURE');
  expectFail(issued.json, { publicKey: 'not-a-pem', nowMs: NOW_MS }, 'INVALID_SIGNATURE');
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  expectFail(issued.json, { publicKey: rsa.publicKey, nowMs: NOW_MS }, 'INVALID_SIGNATURE');
  expectFail({ ...issued.passport, signature: 'AAAA' }, { publicKey: keys.publicKeyPem, nowMs: NOW_MS }, 'INVALID_SIGNATURE');

  // 7. Wrong keyId / commitSha / treeDigest
  expectFail(issued.json, { publicKey: keys.publicKeyPem, expectedKeyId: 'k-other', nowMs: NOW_MS }, 'KEY_MISMATCH');
  expectFail(issued.json, { publicKey: keys.publicKeyPem, expectedCommitSha: COMMIT_B, nowMs: NOW_MS }, 'COMMIT_MISMATCH');
  expectFail(issued.json, { publicKey: keys.publicKeyPem, expectedTreeDigest: TREE_B, nowMs: NOW_MS }, 'TREE_MISMATCH');

  // 8. Expired TTL (at exact boundary and past boundary)
  expectFail(issued.json, { publicKey: keys.publicKeyPem, nowMs: NOW_MS + 300_000 }, 'EXPIRED');
  expectFail(issued.json, { publicKey: keys.publicKeyPem, nowMs: NOW_MS + 301_000 }, 'EXPIRED');
});

test('CLI proofPassportMain and bin/siso-proof-passport.ts support --issue, --verify, and --json', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-proof-passport-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keys = generatePassportKeypair('cli-key');
  const privPath = join(dir, 'priv.pem');
  const pubPath = join(dir, 'pub.pem');
  const slotsPath = join(dir, 'slots.json');
  const passportPath = join(dir, 'passport.json');
  writeFileSync(privPath, keys.privateKeyPem);
  writeFileSync(pubPath, keys.publicKeyPem);
  writeFileSync(slotsPath, JSON.stringify(VALID_SLOTS));

  const logs: string[] = [];
  const errs: string[] = [];
  const deps = { stdout: (s: string) => { logs.push(s); }, stderr: (s: string) => { errs.push(s); } };

  // Usage errors
  errs.length = 0;
  assert.equal(proofPassportMain([], deps), 2);
  assert.match(errs.join(''), /usage: siso-proof-passport\.ts --issue\|--verify/);
  assert.equal(proofPassportMain(['--issue', '--verify', '--in', slotsPath], deps), 2);
  assert.equal(proofPassportMain(['--issue', '--in', slotsPath], deps), 2);
  assert.equal(proofPassportMain(['--verify', '--in', passportPath], deps), 2);
  assert.equal(proofPassportMain(['--verify', '--in', join(dir, 'missing.json'), '--pub', pubPath], deps), 2);

  // Issue to file (plain + --json) and to stdout
  assert.equal(proofPassportMain([
    '--issue', '--in', slotsPath, '--key', privPath, '--commit', COMMIT_A, '--tree', TREE_A,
    '--key-id', 'cli-key', '--ttl', '600', '--now', '2026-12-25T12:00:00.000Z', '--out', passportPath,
  ], deps), 0);
  const rawSaved = readFileSync(passportPath, 'utf8');
  assert.ok(Buffer.byteLength(rawSaved, 'utf8') <= MAX_PASSPORT_BYTES);

  logs.length = 0;
  assert.equal(proofPassportMain([
    '--issue', '--in', slotsPath, '--key', privPath, '--commit', COMMIT_A, '--tree', TREE_A, '--json',
  ], deps), 0);
  assert.equal((parseJson(logs.join('')) as { ok: boolean }).ok, true);

  logs.length = 0;
  assert.equal(proofPassportMain([
    '--issue', '--in', slotsPath, '--key', privPath, '--commit', COMMIT_A, '--tree', TREE_A,
  ], deps), 0);
  assert.equal((parseJson(logs.join('')) as ProofPassport).alg, 'ed25519');

  // Verify ok (--json and plain) + fail (wrong commit)
  logs.length = 0;
  assert.equal(proofPassportMain([
    '--verify', '--in', passportPath, '--pub', pubPath, '--commit', COMMIT_A, '--tree', TREE_A,
    '--key-id', 'cli-key', '--now', '2026-12-25T12:05:00.000Z', '--json',
  ], deps), 0);
  assert.equal((parseJson(logs.join('')) as { ok: boolean }).ok, true);

  assert.equal(proofPassportMain([
    '--verify', '--in', passportPath, '--pub', pubPath, '--now', '2026-12-25T12:05:00.000Z',
  ], deps), 0);
  assert.equal(proofPassportMain([
    '--verify', '--in', passportPath, '--pub', pubPath, '--commit', COMMIT_B, '--now', '2026-12-25T12:05:00.000Z',
  ], deps), 1);

  // Importing bin entrypoint must not trigger main; executing bin entrypoint works (stdout ok + stderr fail)
  const prevExit = process.exitCode;
  await import('../../bin/siso-proof-passport.ts');
  assert.equal(process.exitCode, prevExit);
  const binPath = join(import.meta.dirname, '../../bin/siso-proof-passport.ts');
  const binOut = execFileSync(process.execPath, [
    binPath, '--verify', '--in', passportPath, '--pub', pubPath, '--commit', COMMIT_A, '--tree', TREE_A,
    '--now', '2026-12-25T12:05:00.000Z', '--json',
  ], { encoding: 'utf8' });
  assert.equal((parseJson(binOut) as { ok: boolean }).ok, true);
  const binFail = spawnSync(process.execPath, [
    binPath, '--verify', '--in', passportPath, '--pub', pubPath, '--commit', COMMIT_B, '--now', '2026-12-25T12:05:00.000Z',
  ], { encoding: 'utf8' });
  assert.equal(binFail.status, 1);
  assert.match(binFail.stderr, /COMMIT_MISMATCH/);
});

test('a passport binds the signed v2 manifest bytes and rechecks its current inputs', async t => {
  const { createPrivateKey } = await import('node:crypto');
  const { keygenCiSigner, manifestContext, mintManifestV2, signManifestV2 } = await import('../testloop/index.ts');
  const root = mkdtempSync(join(tmpdir(), 'passport-manifest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signer = keygenCiSigner(), keys = generatePassportKeypair();
  const raw = join(root, 'manifest'), passport = join(root, 'passport'), slots = join(root, 'slots');
  const pub = join(root, 'pub'), key = join(root, 'key'), pin = join(root, 'pin');
  writeFileSync(pin, signer.signerJson);
  writeFileSync(pub, keys.publicKeyPem);
  writeFileSync(key, keys.privateKeyPem);
  writeFileSync(slots, JSON.stringify(VALID_SLOTS));
  const ctx = manifestContext(root, COMMIT_A, '2026-12-25');
  const mint = (ms: number) => {
    const action = { inputs: [{ kind: 'S', pathOrKey: 'optional', digest: 'missing' }], result: 'pass', ms } as const;
    writeFileSync(raw, signManifestV2(mintManifestV2(ctx, signer.kid, { build: action }, NOW_MS), createPrivateKey(signer.privatePem)));
  };
  const args = ['--repo', root, '--commit', COMMIT_A, '--tree', TREE_A, '--now', new Date(NOW_MS).toISOString(),
    '--manifest', raw, '--signer-pub', pin];
  const messages: string[] = [];
  const run = (...argv: string[]) => proofPassportMain([...args, ...argv], { stdout: s => messages.push(s), stderr: s => messages.push(s) });
  const verify = () => run('--verify', '--pub', pub, '--in', passport);
  mint(1);
  assert.equal(run('--issue', '--key', key, '--in', slots, '--out', passport), 0);
  assert.equal(verify(), 0);
  mint(2);
  assert.equal(verify(), 1);
  assert.match(messages.at(-1) ?? '', /differs/);
  mint(1);
  writeFileSync(join(root, 'optional'), 'changed');
  assert.equal(verify(), 1);
  assert.match(messages.at(-1) ?? '', /stale/);
});
