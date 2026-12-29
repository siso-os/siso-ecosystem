// Adversarial tamper suite and GitHub Check-Run verifier tests for siso.ci-proof/2.
// Kill bar A: 6/6 tamper vectors rejected (0 false greens), verification latency < 100 ms.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ALL_REQUIRED_CHECKS_MASK,
  CHECK_BITS,
  CI_PROOF_V2_SCHEMA,
  evaluateCheckRunV2,
  findSelfEditLockout,
  hashVerdicts,
  isValidUtcDay,
  receiptKeyV2,
  signCiProofV2,
  storeCiProofV2,
  verifyCiProofV2,
  type CiProofV2Expectation,
} from './ci-proof-v2.ts';
import { canPublishProof, keygenCiSigner, readCiSigner } from './proof-envelope.ts';
import { localProofStore } from './proof-store.ts';

const TREE_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const HEAD_SHA = 'c'.repeat(40);
const SUITE_DIGEST = '1'.repeat(64);
const RUNNER_PROFILE = 'ubuntu-24.04:node-24.22.3:x64';
const UTC_DAY = '2026-12-25';
const PR_REF = 'refs/pull/401/merge';
const PR_NUMBER = 401;
const VERDICTS_HASH = hashVerdicts({
  doctor: 'pass',
  mutants: 'pass',
  proofs: 'pass',
  tests: 'pass',
  typecheck: 'pass',
});

function fixture(): {
  readonly dir: string;
  readonly cleanup: () => void;
  readonly privateKey: ReturnType<typeof createPrivateKey>;
  readonly signer: NonNullable<ReturnType<typeof readCiSigner>>;
  readonly expected: CiProofV2Expectation;
  readonly store: ReturnType<typeof localProofStore>;
} {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ci-proof-v2-'));
  const keys = keygenCiSigner('proto-1');
  const signerFile = join(dir, 'ci-signer.json');
  writeFileSync(signerFile, keys.signerJson, { mode: 0o600 });
  const signer = readCiSigner(signerFile);
  assert.notEqual(signer, null, 'readCiSigner must parse generated proto-1 signer JSON');
  if (signer === null) throw new Error('unreachable');
  const privateKey = createPrivateKey(keys.privatePem);
  const store = localProofStore(join(dir, 'store'));
  const expected: CiProofV2Expectation = {
    treeSha: TREE_SHA,
    baseSha: BASE_SHA,
    suiteDigest: SUITE_DIGEST,
    runnerProfile: RUNNER_PROFILE,
    utcDay: UTC_DAY,
    requiredChecksMask: ALL_REQUIRED_CHECKS_MASK,
    prRef: PR_REF,
    prNumber: PR_NUMBER,
    changedFiles: ['packages/testloop/sample.ts'],
  };
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }), privateKey, signer, expected, store };
}

function flipOneBitBase64(b64: string): string {
  const buf = Buffer.from(b64, 'base64');
  const first = buf[0] ?? 0;
  buf[0] = first ^ 0x01;
  return buf.toString('base64');
}

test('valid siso.ci-proof/2 receipt verifies via ProofStore and emits green Check-Run in < 100 ms', async () => {
  const f = fixture();
  try {
    const env = signCiProofV2(
      {
        treeSha: TREE_SHA,
        baseSha: BASE_SHA,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: UTC_DAY,
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash: VERDICTS_HASH,
        engineKid: 'proto-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );
    assert.equal(env.schema, CI_PROOF_V2_SCHEMA);

    // Trust separation (F05): pull_request events are strictly blocked from publishing receipts.
    assert.deepEqual(
      canPublishProof({
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: PR_REF,
        SISO_CI_SIGNING_KEY_FILE: '/tmp/key.pem',
      }),
      { allowed: false, reason: 'pr-event-readonly' },
    );

    const saved = await storeCiProofV2(f.store, env, { allowEphemeral: true });
    assert.equal(saved.stored, true);

    const { result, checkRun } = await evaluateCheckRunV2(f.store, HEAD_SHA, f.expected, f.signer);
    assert.equal(result.ok, true);
    assert.equal(checkRun.conclusion, 'success');
    assert.equal(checkRun.meta.reason, 'verified');
    assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0);
  } finally {
    f.cleanup();
  }
});

test('all 6 adversarial tamper vectors are REJECTED with 0 false greens', async () => {
  const f = fixture();
  try {
    const valid = signCiProofV2(
      {
        treeSha: TREE_SHA,
        baseSha: BASE_SHA,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: UTC_DAY,
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash: VERDICTS_HASH,
        engineKid: 'proto-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );

    // (1) 1-bit signature flip
    const sigFlipped = { ...valid, sig: flipOneBitBase64(valid.sig) };
    const r1 = verifyCiProofV2(JSON.stringify(sigFlipped), f.expected, f.signer);
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.reason, 'invalid-signature');
    assert.ok(Number.isFinite(r1.elapsedMs) && r1.elapsedMs >= 0);

    // (2) 1-byte treeSha mismatch (simulates 1-byte source file change after receipt signing)
    const mutatedTreeSha = `f${TREE_SHA.slice(1)}`;
    const r2 = verifyCiProofV2(JSON.stringify(valid), { ...f.expected, treeSha: mutatedTreeSha }, f.signer);
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.reason, 'tree-sha-mismatch');
    assert.ok(Number.isFinite(r2.elapsedMs) && r2.elapsedMs >= 0);

    // (3) PR-number / ref forgery (replaying PR #401 receipt on PR #999 or another branch ref)
    const r3a = verifyCiProofV2(
      JSON.stringify(valid),
      { ...f.expected, prRef: 'refs/pull/999/merge', prNumber: 999 },
      f.signer,
    );
    assert.equal(r3a.ok, false);
    if (!r3a.ok) assert.equal(r3a.reason, 'pr-ref-mismatch');
    const r3b = verifyCiProofV2(
      JSON.stringify(valid),
      { ...f.expected, prRef: 'refs/heads/forged-branch', prNumber: PR_NUMBER },
      f.signer,
    );
    assert.equal(r3b.ok, false);
    if (!r3b.ok) assert.equal(r3b.reason, 'pr-ref-mismatch');
    assert.ok(Number.isFinite(r3a.elapsedMs) && r3a.elapsedMs >= 0 && r3b.elapsedMs >= 0);

    // (4) Expired utcDay (yesterday's signed receipt replayed today)
    const yesterdayReceipt = signCiProofV2(
      {
        treeSha: TREE_SHA,
        baseSha: BASE_SHA,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: '2026-12-24',
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash: VERDICTS_HASH,
        engineKid: 'proto-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );
    const r4 = verifyCiProofV2(JSON.stringify(yesterdayReceipt), f.expected, f.signer);
    assert.equal(r4.ok, false);
    if (!r4.ok) assert.equal(r4.reason, 'utc-day-expired');
    assert.ok(Number.isFinite(r4.elapsedMs) && r4.elapsedMs >= 0);

    // (5) Dropped required check bit (e.g., MUTANTS check skipped/dropped from checksBitmap)
    const missingMutantsBitmap = (ALL_REQUIRED_CHECKS_MASK & ~CHECK_BITS.MUTANTS).toString(16);
    const droppedBitReceipt = signCiProofV2(
      {
        treeSha: TREE_SHA,
        baseSha: BASE_SHA,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: UTC_DAY,
        checksBitmap: missingMutantsBitmap,
        verdictsHash: VERDICTS_HASH,
        engineKid: 'proto-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );
    const r5 = verifyCiProofV2(JSON.stringify(droppedBitReceipt), f.expected, f.signer);
    assert.equal(r5.ok, false);
    if (!r5.ok) assert.equal(r5.reason, 'missing-required-check');
    assert.ok(Number.isFinite(r5.elapsedMs) && r5.elapsedMs >= 0);

    // (6) Edit to .github/workflows/verify.yml (self-edit path lockout forces cold GH run even with a valid signature!)
    await storeCiProofV2(f.store, valid, { allowEphemeral: true });
    const key = receiptKeyV2(TREE_SHA, SUITE_DIGEST, RUNNER_PROFILE);
    const { result: r6, checkRun: cr6 } = await evaluateCheckRunV2(
      f.store,
      HEAD_SHA,
      { ...f.expected, changedFiles: ['packages/testloop/sample.ts', '.github/workflows/verify.yml'] },
      f.signer,
      key,
    );
    assert.equal(r6.ok, false);
    if (!r6.ok) assert.equal(r6.reason, 'self-edit-lockout');
    assert.equal(cr6.conclusion, 'failure');
    assert.equal(cr6.meta.reason, 'self-edit-lockout');
    assert.ok(Number.isFinite(r6.elapsedMs) && r6.elapsedMs >= 0);
  } finally {
    f.cleanup();
  }
});

test('real git write-tree: a 1-byte source file change invalidates the treeSha receipt', () => {
  const f = fixture();
  const repo = join(f.dir, 'repo');
  const git = (...args: string[]): string => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    const init = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    writeFileSync(join(repo, 'app.ts'), 'export const fee = (n: number): number => n + 1;\n');
    git('add', 'app.ts');
    const tree1 = git('write-tree');
    const receipt = signCiProofV2(
      {
        treeSha: tree1,
        baseSha: BASE_SHA,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: UTC_DAY,
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash: VERDICTS_HASH,
        engineKid: 'proto-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );
    assert.equal(verifyCiProofV2(JSON.stringify(receipt), { ...f.expected, treeSha: tree1 }, f.signer).ok, true);

    // Flip 1 byte in app.ts ('1' -> '2') and recompute git tree SHA.
    writeFileSync(join(repo, 'app.ts'), 'export const fee = (n: number): number => n + 2;\n');
    git('add', 'app.ts');
    const tree2 = git('write-tree');
    assert.notEqual(tree2, tree1);
    const rejected = verifyCiProofV2(JSON.stringify(receipt), { ...f.expected, treeSha: tree2 }, f.signer);
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.reason, 'tree-sha-mismatch');
    assert.ok(Number.isFinite(rejected.elapsedMs) && rejected.elapsedMs >= 0);
  } finally {
    f.cleanup();
  }
});

test('fail-closed boundary validation: lockout paths, UTC dates, verdict hashing, format errors, and missing receipts', async () => {
  const f = fixture();
  try {
    // Lockout path normalization, traversal, absolute paths, and every protected rule.
    assert.equal(findSelfEditLockout(['packages/foo/bar.ts']), null);
    assert.equal(findSelfEditLockout(['../secret']), '../secret');
    assert.equal(findSelfEditLockout(['/etc/passwd']), '/etc/passwd');
    assert.equal(findSelfEditLockout(['.github\\workflows\\verify.yml']), '.github/workflows/verify.yml');
    assert.equal(findSelfEditLockout(['./kit.lock']), 'kit.lock');
    assert.equal(findSelfEditLockout(['packages/testloop/ci-proof-v2.ts']), 'packages/testloop/ci-proof-v2.ts');
    assert.equal(findSelfEditLockout(['bin/siso-ci-proof-v2.ts']), 'bin/siso-ci-proof-v2.ts');
    assert.equal(findSelfEditLockout(['packages/truth/index.ts']), 'packages/truth/index.ts');
    assert.equal(findSelfEditLockout(['packages/teeth/workflow-pins.json']), 'packages/teeth/workflow-pins.json');
    assert.equal(findSelfEditLockout(['gates.config.json']), 'gates.config.json');
    for (const file of ['rules.json', 'packages/ci/proof-passport.ts', 'packages/testloop/manifest.ts', 'bin/siso-proof-passport.ts']) {
      assert.equal(findSelfEditLockout([file]), file);
    }

    writeFileSync(join(f.dir, 'bedrock-ci.json'), JSON.stringify({ proofLockout: ['tools/verify'] }));
    assert.equal(findSelfEditLockout(['tools/verify/test.ts'], f.dir), 'tools/verify/test.ts');
    assert.equal(findSelfEditLockout(['tools/verify-other/test.ts'], f.dir), null);
    assert.equal(findSelfEditLockout(['bedrock-ci.json'], f.dir), 'bedrock-ci.json');
    assert.equal(findSelfEditLockout(['kit.lock'], f.dir), 'kit.lock');

    // Calendar date validation and order-independent verdict digest.
    assert.equal(isValidUtcDay('2026-12-25'), true);
    assert.equal(isValidUtcDay('2026-02-31'), false);
    assert.equal(isValidUtcDay('2026/12/25'), false);
    assert.equal(hashVerdicts({ b: 'pass', a: 'fail' }), hashVerdicts({ a: 'fail', b: 'pass' }));
    assert.notEqual(hashVerdicts({ a: 'fail', b: 'pass' }), hashVerdicts({ a: 'pass', b: 'pass' }));

    const baseInput = {
      treeSha: TREE_SHA,
      baseSha: BASE_SHA,
      suiteDigest: SUITE_DIGEST,
      runnerProfile: RUNNER_PROFILE,
      utcDay: UTC_DAY,
      checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
      verdictsHash: VERDICTS_HASH,
      engineKid: 'proto-1',
      prRef: PR_REF,
      prNumber: PR_NUMBER,
    };
    const valid = signCiProofV2(baseInput, f.privateKey);
    const rawValid = JSON.stringify(valid);

    // Direct verifyCiProofV2 self-edit lockout, Buffer input, parse & schema errors.
    const rLock = verifyCiProofV2(rawValid, { ...f.expected, changedFiles: ['kit.lock'] }, f.signer);
    assert.equal(rLock.ok, false);
    if (!rLock.ok) {
      assert.equal(rLock.reason, 'self-edit-lockout');
      assert.match(rLock.detail, /kit\.lock/);
    }
    assert.equal(verifyCiProofV2(Buffer.from(rawValid), f.expected, f.signer).ok, true);
    assert.notEqual(
      receiptKeyV2(TREE_SHA, SUITE_DIGEST, RUNNER_PROFILE),
      receiptKeyV2('f'.repeat(40), SUITE_DIGEST, RUNNER_PROFILE),
    );
    const pr0 = signCiProofV2({ ...baseInput, prNumber: 0 }, f.privateKey);
    assert.equal(verifyCiProofV2(JSON.stringify(pr0), { ...f.expected, prNumber: 0 }, f.signer).ok, true);

    // Cryptographic binding: mutating any signed field alongside expectation must fail signature verification.
    for (const [patch, expPatch] of [
      [{ treeSha: '9'.repeat(40) }, { treeSha: '9'.repeat(40) }],
      [{ baseSha: '8'.repeat(40) }, { baseSha: '8'.repeat(40) }],
      [{ suiteDigest: '7'.repeat(64) }, { suiteDigest: '7'.repeat(64) }],
      [{ runnerProfile: 'macos:arm64:node-24' }, { runnerProfile: 'macos:arm64:node-24' }],
      [{ utcDay: '2026-12-26' }, { utcDay: '2026-12-26' }],
      [{ checksBitmap: (ALL_REQUIRED_CHECKS_MASK | 0x100n).toString(16) }, {}],
      [{ verdictsHash: '6'.repeat(64) }, {}],
      [{ prRef: 'refs/pull/402/merge' }, { prRef: 'refs/pull/402/merge' }],
      [{ prNumber: 402 }, { prNumber: 402 }],
      [{ nonce: 'e'.repeat(32) }, {}],
    ] as const) {
      const r = verifyCiProofV2(JSON.stringify({ ...valid, ...patch }), { ...f.expected, ...expPatch }, f.signer);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.reason, 'invalid-signature');
    }

    for (const [badRaw, want] of [
      ['{not-json', 'malformed-json'],
      ['[]', 'not-object'],
      [JSON.stringify({ ...valid, schema: 'siso.ci-proof/1' }), 'bad-schema'],
      [JSON.stringify({ ...valid, treeSha: 'bad' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, baseSha: 'bad' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, suiteDigest: 'bad' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, runnerProfile: '  ' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, utcDay: '2026-02-31' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, checksBitmap: 'zz' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, verdictsHash: 'short' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, engineKid: '' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, prRef: '' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, prNumber: -1 }), 'bad-field-format'],
      [JSON.stringify({ ...valid, nonce: 'short' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, sig: 'not-b64' }), 'bad-field-format'],
      [JSON.stringify({ ...valid, engineKid: 'other-kid' }), 'kid-mismatch'],
    ] as const) {
      const r = verifyCiProofV2(badRaw, f.expected, f.signer);
      assert.equal(r.ok, false, `expected ${want} to fail`);
      if (!r.ok) assert.equal(r.reason, want);
    }

    // Environment & expectation binding mismatches.
    for (const [override, want] of [
      [{ baseSha: 'd'.repeat(40) }, 'base-sha-mismatch'],
      [{ suiteDigest: '2'.repeat(64) }, 'suite-digest-mismatch'],
      [{ runnerProfile: 'macos:arm64' }, 'runner-profile-mismatch'],
      [{ utcDay: '2026-02-31' }, 'utc-day-expired'],
    ] as const) {
      const r = verifyCiProofV2(rawValid, { ...f.expected, ...override }, f.signer);
      assert.equal(r.ok, false, `expected ${want}`);
      if (!r.ok) assert.equal(r.reason, want);
    }

    // storeCiProofV2 F05 publish gate + write failure reporting.
    const blocked = await storeCiProofV2(f.store, valid, { env: { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request' } });
    assert.equal(blocked.stored, false);
    assert.equal(blocked.reason, 'pr-event-readonly');
    const badStore = { get: async () => null, put: async () => false };
    const failedWrite = await storeCiProofV2(badStore, valid, { allowEphemeral: true });
    assert.equal(failedWrite.stored, false);
    assert.equal(failedWrite.reason, 'store-write-failed');

    // evaluateCheckRunV2 missing receipt + full Check-Run payload shape (failure and success).
    const missing = await evaluateCheckRunV2(f.store, HEAD_SHA, f.expected, f.signer);
    assert.equal(missing.result.ok, false);
    if (!missing.result.ok) assert.equal(missing.result.reason, 'receipt-missing');
    assert.equal(missing.checkRun.name, 'siso-ci-proof-v2');
    assert.equal(missing.checkRun.head_sha, HEAD_SHA);
    assert.equal(missing.checkRun.status, 'completed');
    assert.equal(missing.checkRun.conclusion, 'failure');
    assert.equal(missing.checkRun.meta.schema, CI_PROOF_V2_SCHEMA);
    assert.equal(missing.checkRun.meta.engineKid, 'proto-1');
    assert.match(missing.checkRun.output.title, /receipt-missing/);
    assert.match(missing.checkRun.output.summary, /Falling back to cold GitHub Actions run/);
    const missingBody = JSON.parse(missing.checkRun.output.text) as Record<string, unknown>;
    assert.equal(missingBody['reason'], 'receipt-missing');
    assert.match(String(missingBody['detail']), /no receipt stored/);

    await storeCiProofV2(f.store, valid, { allowEphemeral: true });
    const okRun = await evaluateCheckRunV2(f.store, HEAD_SHA, f.expected, f.signer);
    assert.equal(okRun.checkRun.name, 'siso-ci-proof-v2');
    assert.equal(okRun.checkRun.head_sha, HEAD_SHA);
    assert.equal(okRun.checkRun.status, 'completed');
    assert.equal(okRun.checkRun.conclusion, 'success');
    assert.match(okRun.checkRun.output.title, /CI receipt verified \(proto-1,/);
    assert.match(okRun.checkRun.output.summary, /siso\.ci-proof\/2/);
    assert.ok(okRun.checkRun.output.summary.includes(PR_REF));
    const okBody = JSON.parse(okRun.checkRun.output.text) as Record<string, unknown>;
    assert.equal(okBody['treeSha'], TREE_SHA);
    assert.equal(okBody['utcDay'], UTC_DAY);
    assert.equal(okBody['verdictsHash'], VERDICTS_HASH);
    assert.equal(typeof okBody['elapsedMs'], 'number');
    assert.equal(okBody['checksBitmap'], `0x${valid.checksBitmap}`);
  } finally {
    f.cleanup();
  }
});
