import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseJson, sha256 } from '../contract/contract.api.ts';
import {
  canonicalJson, generatePassportKeypair, issuePassport, MAX_PASSPORT_BYTES, PROOF_PASSPORT_SCHEMA,
  proofPassportMain, REQUIRED_PROOF_SLOTS, toolchainDigest, verifyPassport, type ProofPassport, type ProofSlots,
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

test('planted replay: a passport of another repository, a pull request, the pr clock or another toolchain is refused', () => {
  const keys = generatePassportKeypair();
  const here = { repo: 'acme/shop', ref: 'refs/heads/main', clock: 'trunk', toolchainDigest: toolchainDigest() } as const;
  const base = { commitSha: COMMIT_A, treeDigest: TREE_A, keyId: 'k', ttlSeconds: 60, proofs: VALID_SLOTS, privateKey: keys.privateKeyPem, nowMs: NOW_MS };
  const answer = (raw: string, expectedBinding = {}): string => {
    const res = verifyPassport(raw, { publicKey: keys.publicKeyPem, nowMs: NOW_MS, expectedBinding });
    return res.ok ? 'ok' : res.reason;
  };
  const good = issuePassport({ ...base, ...here });
  assert.equal(answer(good.json, here), 'ok');
  assert.equal(answer(good.json), 'ok', 'a caller that asks for nothing gets the old answer');
  for (const [name, value, reason] of [
    ['repo', 'acme/other', 'REPO_MISMATCH'], ['ref', 'refs/pull/7/merge', 'REF_MISMATCH'],
    ['clock', 'pr', 'CLOCK_MISMATCH'], ['toolchainDigest', '9'.repeat(64), 'TOOLCHAIN_MISMATCH'],
  ] as const) {
    assert.equal(answer(issuePassport({ ...base, ...here, [name]: value }).json, here), reason);
    const { [name]: _gone, ...rest } = here;
    assert.equal(answer(issuePassport({ ...base, ...rest }).json, here), reason, `${name} is not bound at all`);
    // Written over, added or taken away after signing.
    const edited = (payload: unknown): string => JSON.stringify({ ...good.passport, payload });
    assert.equal(answer(edited({ ...good.passport.payload, [name]: value })), 'DIGEST_MISMATCH');
    const { [name]: _taken, ...without } = good.passport.payload;
    assert.equal(answer(edited(without)), 'DIGEST_MISMATCH');
    assert.equal(answer(edited({ ...good.passport.payload, [name]: 7 })), 'INVALID_SCHEMA');
    assert.throws(() => issuePassport({ ...base, ...here, [name]: 'no good\n' }), new RegExp(name));
  }
});

test('planted dummy: an all-zero digest in any slot is never issued and never verified', () => {
  const keys = generatePassportKeypair();
  const base = { commitSha: COMMIT_A, treeDigest: TREE_A, keyId: 'k', ttlSeconds: 60, privateKey: keys.privateKeyPem, nowMs: NOW_MS };
  const good = issuePassport({ ...base, proofs: VALID_SLOTS });
  for (const slot of REQUIRED_PROOF_SLOTS) {
    const proofs = { ...VALID_SLOTS, [slot]: '0'.repeat(64) };
    assert.throws(() => issuePassport({ ...base, proofs }), new RegExp(`dummy.*${slot}`));
    // Signed by a tool that did not look: right in every other way.
    const payload = { ...good.passport.payload, proofs }, text = canonicalJson(payload);
    const signature = sign(null, Buffer.from(text), createPrivateKey(keys.privateKeyPem)).toString('base64');
    const raw = JSON.stringify({ payload, payloadSha256: sha256(text), alg: 'ed25519', signature });
    const res = verifyPassport(raw, { publicKey: keys.publicKeyPem, nowMs: NOW_MS });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'MISSING_PROOF_SLOT');
  }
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

test('--strict needs every binding, a clean checkout of that commit, and no change to the checks themselves', async t => {
  const { createPrivateKey } = await import('node:crypto');
  const { keygenCiSigner, manifestContext, mintManifestV2, signManifestV2 } = await import('../testloop/index.ts');
  const root = mkdtempSync(join(tmpdir(), 'passport-strict-')), files = mkdtempSync(join(tmpdir(), 'passport-files-'));
  t.after(() => { for (const dir of [root, files]) rmSync(dir, { recursive: true, force: true }); });
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@localhost'];
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...who, ...args], { encoding: 'utf8' }).trim();
  const commit = (file: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    appendFileSync(join(root, file), 'x\n');
    git('add', '-A');
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  const signer = keygenCiSigner(), keys = generatePassportKeypair(), other = generatePassportKeypair();
  const at = (name: string) => join(files, name);
  writeFileSync(at('signer.json'), signer.signerJson);
  writeFileSync(at('pub'), keys.publicKeyPem);
  writeFileSync(at('other-pub'), other.publicKeyPem);
  writeFileSync(at('key'), keys.privateKeyPem);
  writeFileSync(at('slots'), JSON.stringify(VALID_SLOTS));
  git('init', '-q');
  let log = '', env: NodeJS.ProcessEnv = {};
  const cli = (...argv: string[]) => {
    log = '';
    return proofPassportMain([...argv, '--now', new Date(NOW_MS).toISOString()], { env, stdout: s => { log += s; }, stderr: s => { log += s; } });
  };
  const bound = () => ({
    '--repo': root, '--commit': git('rev-parse', 'HEAD'), '--tree': git('rev-parse', 'HEAD^{tree}'),
    '--manifest': at('manifest'), '--signer-pub': at('signer.json'),
  });
  const issue = (ttl = '3600') => {
    const { '--commit': sha } = bound();
    const action = { inputs: [{ kind: 'S', pathOrKey: 'optional', digest: 'missing' }], result: 'pass', ms: 1 } as const;
    const manifest = mintManifestV2(manifestContext(root, sha, '2026-12-25'), signer.kid, { build: action }, NOW_MS);
    writeFileSync(at('manifest'), signManifestV2(manifest, createPrivateKey(signer.privatePem)));
    assert.equal(cli('--issue', '--in', at('slots'), '--key', at('key'), '--ttl', ttl, '--out', at('passport'), ...Object.entries(bound()).flat()), 0, log);
  };
  const strict = (more: Record<string, string> = {}, drop = '') => {
    const all = { '--in': at('passport'), '--pub': at('pub'), ...bound(), '--changed-base': git('rev-parse', 'HEAD^1'), ...more };
    return cli('--verify', '--strict', ...Object.entries(all).filter(([name]) => name !== drop).flat());
  };

  const first = commit('src/a.ts');
  commit('src/b.ts');
  issue();
  assert.equal(strict(), 0, log);
  for (const name of ['--commit', '--tree', '--manifest', '--signer-pub', '--repo', '--pub', '--changed-base']) {
    assert.equal(strict({}, name), 2, `${name} may not be left out`);
  }
  assert.equal(cli('--issue', '--strict', '--in', at('slots')), 2);
  assert.equal(cli('--verify', '--in', at('passport'), '--pub', at('pub'), '--changed-base', first), 2, 'only strict looks at changes');
  assert.equal(strict({ '--commit': first }), 1);
  assert.match(log, /not at --commit/);
  assert.equal(strict({ '--tree': TREE_A }), 1);
  assert.match(log, /not the tree/);
  for (const base of ['HEAD^1', COMMIT_B]) assert.equal(strict({ '--changed-base': base }), 1, base);
  assert.equal(strict({ '--pub': at('other-pub') }), 1);
  assert.match(log, /INVALID_SIGNATURE/);

  // Planted tampering: one changed digest in the passport, then one changed byte in the manifest.
  const passport = readFileSync(at('passport'), 'utf8'), manifest = readFileSync(at('manifest'), 'utf8');
  writeFileSync(at('passport'), passport.replace(VALID_SLOTS.secretScanDigest, '6'.repeat(64)));
  assert.equal(strict(), 1);
  assert.match(log, /DIGEST_MISMATCH/);
  writeFileSync(at('passport'), passport);
  writeFileSync(at('manifest'), manifest.replace('"ms":1', '"ms":2'));
  assert.equal(strict(), 1);
  assert.match(log, /invalid, stale or incomplete/);
  writeFileSync(at('manifest'), manifest);
  assert.equal(strict(), 0, log);

  issue('86401');
  assert.equal(strict(), 1);
  assert.match(log, /longer than a day/);
  issue();
  writeFileSync(join(root, 'src/a.ts'), 'not committed');
  assert.equal(strict(), 1);
  assert.match(log, /differs from --commit/);
  git('checkout', '--', '.');

  assert.equal(strict({ '--changed-files': 'src/c.ts' }, '--changed-base'), 0, log);
  assert.equal(strict({ '--changed-files': 'kit.lock' }), 1, 'a named file adds to what git lists');
  // Each of these gets a passport that is right in every way, and still runs cold.
  for (const file of ['.github/workflows/ci.yml', 'kit.lock', 'rules.json', 'packages/testloop/proof-store.ts', 'packages/truth/index.ts']) {
    commit(file);
    issue();
    assert.equal(strict(), 1, file);
    assert.match(log, new RegExp(`cold run: ${file.replaceAll('.', '\\.')} decides`));
    git('rm', '-qr', file);
    git('commit', '-qm', 'gone');
    issue();
    assert.equal(strict(), 1, `${file} taken away`);
  }
  commit('src/d.ts');
  issue();
  assert.equal(strict({ '--changed-files': 'bedrock-ci.json' }), 1, 'the contract');
  assert.equal(strict(), 0, log);

  // Planted replays on GitHub Actions: the same commit, tree, key and manifest, signed by another run than a push to this trunk.
  const pr = { GITHUB_REPOSITORY: 'acme/shop', GITHUB_REF: 'refs/pull/7/merge', GITHUB_EVENT_NAME: 'pull_request', SISO_CI_DEFAULT_BRANCH: 'main' };
  const push = { ...pr, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push' };
  const replay = (from: NodeJS.ProcessEnv, more: Record<string, string> = {}, to: NodeJS.ProcessEnv = pr): number => {
    env = from;
    issue();
    env = to;
    return strict(more);
  };
  assert.equal(replay(push), 0, log);
  for (const [from, why] of [
    [{ ...push, GITHUB_REPOSITORY: 'acme/other' }, /REPO_MISMATCH/], [{}, /REPO_MISMATCH: repo \(not bound\)/],
    [pr, /REF_MISMATCH/], [{ ...pr, GITHUB_REF: 'refs/heads/main' }, /CLOCK_MISMATCH/], [{ ...push, GITHUB_REF: 'refs/heads/topic' }, /REF_MISMATCH/],
  ] as const) {
    assert.equal(replay(from), 1);
    assert.match(log, why);
  }
  assert.equal(replay(push, { '--toolchain-digest': '9'.repeat(64) }), 1);
  assert.match(log, /TOOLCHAIN_MISMATCH/);
  // Away from GitHub Actions nothing says which repository this is, and a pull request is still none of the trunk.
  assert.equal(replay(push, {}, {}), 1);
  assert.match(log, /--repo-id/);
  assert.equal(replay(push, { '--repo-id': 'acme/shop' }, {}), 0, log);
  assert.equal(replay(pr, { '--repo-id': 'acme/shop' }, {}), 1);
  assert.match(log, /pr clock/);
  assert.equal(strict({ '--clock': 'weekly' }), 2);
});

test('the reusable workflow reuses a passport only when asked, and never for a fork, a push or a cached proof', () => {
  const text = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci-fast.yml'), 'utf8');
  const step = /- name: Reuse the proof[^]*?(?=\n {6}- )/.exec(text)?.[0] ?? '';
  const guard = /if: >-([^]*?)\n {8}\w/.exec(step)?.[1] ?? '';
  assert.match(text, /passport-reuse:\n[^]*?type: boolean\n {8}default: false/);
  for (const need of ['inputs.passport-reuse &&', "inputs.clock == 'pr' &&", 'github.event.pull_request.head.repo.full_name == github.repository']) {
    assert.ok(guard.includes(need), need);
  }
  assert.doesNotMatch(guard, /"push"|pull_request_target/);
  assert.match(step, /event=push&branch=\$SISO_CI_DEFAULT_BRANCH&head_sha=\$commit&status=success/);
  assert.match(step, /--verify --strict/);
  assert.doesNotMatch(step, /bedrock-trunk|actions\/cache@|actions\/cache\//);
  const sign = /- name: Sign the proof[^]*?(?=\n {6}- )/.exec(text)?.[0] ?? '', signGuard = /if: >-([^]*?)\n {8}\w/.exec(sign)?.[1] ?? '';
  for (const need of ['success() &&', "inputs.clock == 'trunk' &&", "github.event_name == 'push' &&",
    "github.ref == format('refs/heads/{0}', github.event.repository.default_branch) &&", "steps.gates.outputs.publish == 'true'"]) {
    assert.ok(signGuard.includes(need), need);
  }
  assert.doesNotMatch(signGuard, /pull_request|\|\|/);
  assert.equal(text.match(/secrets\.passport-signing-key \}\}/g)?.length, 1, 'one step sees the key');
  assert.ok(sign.includes('SIGNING_KEY: ${{ secrets.passport-signing-key }}'), 'the signing step holds it');
  assert.match(text, /if: success\(\) && steps\.sign\.outputs\.issued == 'true'\n {8}uses: actions\/upload-artifact@/);
  assert.ok(text.indexOf('id: passport') < text.indexOf('id: restore'), 'it decides before anything is restored');
  for (const id of ['id: restore', 'id: gates', 'Install locked npm dependencies', 'Check the consumer CI benchmark baseline']) {
    assert.match(text.slice(text.indexOf(id), text.indexOf(id) + 160), /if: steps\.passport\.outputs\.reused != 'true'/, id);
  }
});

test('the reuse step falls back to the full run when GitHub, the artifact or the passport fails', t => {
  const text = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci-fast.yml'), 'utf8');
  const step = /- name: Reuse the proof[^]*?(?=\n {6}- )/.exec(text)?.[0] ?? '';
  const script = (/run: \|\n([^]*)$/.exec(step)?.[1] ?? '').replaceAll(/^ {10}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'passport-step-')), consumer = join(dir, 'consumer');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['consumer', 'bin', 'temp']) mkdirSync(join(dir, name));
  const git = (...args: string[]) => execFileSync('git', ['-C', consumer, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args]);
  git('init', '-q');
  const run = (gh: string, node: string) => {
    for (const [name, body] of Object.entries({ gh, node })) writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    writeFileSync(join(dir, 'output'), '');
    const r = spawnSync('bash', ['-c', script], { cwd: consumer, encoding: 'utf8', env: {
      PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, GITHUB_OUTPUT: join(dir, 'output'), RUNNER_TEMP: join(dir, 'temp'),
      GITHUB_REPOSITORY: 'a/b', SISO_CI_DEFAULT_BRANCH: 'main',
    } });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(join(dir, 'output'), 'utf8');
  };
  const list = 'if [ "$1" = api ]; then echo 7; fi';
  assert.equal(run(list, 'exit 0'), '', 'no commit at all');
  for (const message of ['one', 'two']) git('commit', '-q', '--allow-empty', '-m', message);
  assert.equal(run('exit 1', 'exit 0'), '', 'GitHub refuses');
  assert.equal(run('exit 0', 'exit 0'), '', 'no green push of this commit');
  assert.equal(run('if [ "$1" = api ]; then echo 7; else exit 1; fi', 'exit 0'), '', 'no artifact');
  assert.equal(run(list, 'exit 1'), '', 'the passport is refused');
  assert.equal(run(list, 'exit 0'), 'reused=true\n');
});

test('the signing step publishes a passport that strict verification accepts, and a bad key only warns', t => {
  const text = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci-fast.yml'), 'utf8');
  const step = /- name: Sign the proof[^]*?(?=\n {6}- )/.exec(text)?.[0] ?? '';
  const script = (/run: \|\n([^]*)$/.exec(step)?.[1] ?? '').replaceAll(/^ {10}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'passport-sign-')), consumer = join(dir, 'consumer'), temp = join(dir, 'temp');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of [temp, join(consumer, '.out/ci')]) mkdirSync(path, { recursive: true });
  symlinkSync(join(import.meta.dirname, '../..'), join(dir, 'bedrock'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', consumer, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(consumer, '.gitignore'), '.out\n');
  writeFileSync(join(consumer, 'package.json'), '{"type":"module"}');
  writeFileSync(join(consumer, 'bedrock-ci.json'), '{"testGlobs":["*.test.ts"]}');
  writeFileSync(join(consumer, 'sum.test.ts'), "import { test } from 'node:test'; import assert from 'node:assert/strict';"
    + " test('sum', () => assert.equal(1 + 1, 2));\n");
  git('add', '-A');
  git('commit', '-qm', 'one');
  const digest = 'a'.repeat(64);
  writeFileSync(join(consumer, '.out/ci/passport-slots.json'), JSON.stringify({
    ciProofDigest: digest, secretScanDigest: digest, formalCoresDigest: digest, edgDigest: digest, visualQaDigest: digest, scarCount: 0,
  }));
  const commit = git('rev-parse', 'HEAD'), output = join(dir, 'output'), out = join(temp, `passport-${commit}`);
  const sign = (key: string) => {
    writeFileSync(output, '');
    const run = spawnSync('bash', ['-c', script], { cwd: consumer, encoding: 'utf8', timeout: 60_000, env: {
      PATH: process.env['PATH'], HOME: process.env['HOME'], RUNNER_TEMP: temp, GITHUB_OUTPUT: output, SIGNING_KEY: key,
      GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: commit,
    } });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(readdirSync(temp).filter(name => name.startsWith('sign.')), [], 'the key is gone');
    return { log: run.stdout + run.stderr, issued: readFileSync(output, 'utf8') };
  };
  const none = sign('');
  assert.deepEqual([none.log, none.issued], ['', ''], 'a repository without a key signs nothing and hears nothing');
  const bad = sign('not a key');
  assert.match(bad.log, /::warning::No proof published/);
  assert.equal(bad.issued, '');
  const { privateKey } = generateKeyPairSync('ed25519');
  const good = sign(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  assert.equal(good.issued, 'issued=true\n', good.log);
  assert.deepEqual(readdirSync(out).toSorted(), ['manifest-trunk', 'passport.json', 'passport.pub', 'signer.json']);
  let log = '';
  const print = (s: string) => { log += s; };
  assert.equal(proofPassportMain(['--verify', '--strict', '--repo', consumer, '--commit', commit, '--tree', git('rev-parse', 'HEAD^{tree}'),
    '--changed-files', 'sum.test.ts', '--in', join(out, 'passport.json'), '--pub', join(out, 'passport.pub'),
    '--manifest', join(out, 'manifest-trunk'), '--signer-pub', join(out, 'signer.json')], { env: {}, stdout: print, stderr: print }), 0, log);
});
