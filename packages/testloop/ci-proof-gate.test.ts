// Fail-closed tests for packages/testloop/ci-proof-gate.ts: proves 0 false greens on tamper, stale tree,
// workflow/teeth/gates self-edit lockout, expired UTC day, missing checks, and deterministic shadow audit.
import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ALL_REQUIRED_CHECKS_MASK,
  CHECK_BITS,
  hashVerdicts,
  signCiProofV2,
  storeCiProofV2,
  type CiProofV2Expectation,
} from './ci-proof-v2.ts';
import {
  CI_FAST_LAND_VERDICT_SCHEMA,
  evaluateFastLandGate,
  findFastLandLockout,
  sampleColdShadowAudit,
} from './ci-proof-gate.ts';
import { keygenCiSigner, readCiSigner } from './proof-envelope.ts';
import { localProofStore } from './proof-store.ts';

const TREE_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const SUITE_DIGEST = '1'.repeat(64);
const RUNNER_PROFILE = 'ubuntu-24.04:node-24.22.3:x64';
const UTC_DAY = '2026-12-25';
const PR_REF = 'refs/pull/432/merge';
const PR_NUMBER = 432;
const VERDICTS_HASH = hashVerdicts({
  doctor: 'pass',
  mutants: 'pass',
  proofs: 'pass',
  tests: 'pass',
  typecheck: 'pass',
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ci-proof-gate-'));
  const keys = keygenCiSigner('gate-kid-1');
  const signerPath = join(dir, 'ci-signer.json');
  writeFileSync(signerPath, keys.signerJson, { mode: 0o600 });
  const signer = readCiSigner(signerPath);
  if (signer === null) throw new Error('signer parse failed');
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
    changedFiles: ['packages/ci/eig-order.ts'],
  };
  const envelope = signCiProofV2(
    {
      treeSha: TREE_SHA,
      baseSha: BASE_SHA,
      suiteDigest: SUITE_DIGEST,
      runnerProfile: RUNNER_PROFILE,
      utcDay: UTC_DAY,
      checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
      verdictsHash: VERDICTS_HASH,
      engineKid: 'gate-kid-1',
      prRef: PR_REF,
      prNumber: PR_NUMBER,
    },
    privateKey,
  );
  return {
    dir,
    signer,
    privateKey,
    store,
    expected,
    envelope,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('valid Ed25519 receipt returns SKIP_VERIFIED when shadow audit does not trigger', async () => {
  const f = setup();
  try {
    await storeCiProofV2(f.store, f.envelope, { allowEphemeral: true });
    const decision = await evaluateFastLandGate({
      expected: f.expected,
      signer: f.signer,
      store: f.store,
      shadowAuditRate: 0,
    });
    assert.equal(decision.schema, CI_FAST_LAND_VERDICT_SCHEMA);
    assert.equal(decision.verdict, 'SKIP_VERIFIED');
    assert.equal(decision.skipCold, true);
    assert.equal(decision.reason, 'verified');
    assert.equal(decision.engineKid, 'gate-kid-1');
  } finally {
    f.cleanup();
  }
});

test('workflow, packages/teeth, packages/gates, and fast-land self-edits ALWAYS force RUN_COLD:self-edit-lockout', async () => {
  const f = setup();
  try {
    await storeCiProofV2(f.store, f.envelope, { allowEphemeral: true });
    const lockedPaths = [
      '.github/workflows/verify.yml',
      'packages/teeth/workflow-and-lint-lock.ts',
      'packages/teeth/strict-test-assert.ts',
      'packages/gates/v2/engine.ts',
      'packages/gates/bin/siso-gates.ts',
      'packages/testloop/ci-proof-gate.ts',
      'bin/siso-fast-land.ts',
      '../escape.ts',
    ];
    for (const p of lockedPaths) {
      assert.notEqual(findFastLandLockout([p]), null, `${p} must be locked`);
      const decision = await evaluateFastLandGate({
        expected: { ...f.expected, changedFiles: ['packages/ci/eig-order.ts', p] },
        signer: f.signer,
        store: f.store,
        shadowAuditRate: 0,
      });
      assert.equal(decision.verdict, 'RUN_COLD:self-edit-lockout', `locked path ${p} must never produce SKIP_VERIFIED`);
      assert.equal(decision.skipCold, false);
    }
  } finally {
    f.cleanup();
  }
});

test('planted tamper, stale treeSha, expired UTC day, missing check bit, and missing receipt yield 0 false greens', async () => {
  const f = setup();
  try {
    // 1. Tampered signature
    const sigBuf = Buffer.from(f.envelope.sig, 'base64');
    sigBuf[0] = (sigBuf[0] ?? 0) ^ 0xff;
    const tamperedRaw = JSON.stringify({ ...f.envelope, sig: sigBuf.toString('base64') });
    const tamperDec = await evaluateFastLandGate({
      expected: f.expected,
      signer: f.signer,
      rawReceipt: tamperedRaw,
      shadowAuditRate: 0,
    });
    assert.equal(tamperDec.verdict, 'RUN_COLD:invalid-signature');
    assert.equal(tamperDec.skipCold, false);

    // 2. Stale treeSha (receipt signed for old tree, PR head moved)
    const staleDec = await evaluateFastLandGate({
      expected: { ...f.expected, treeSha: 'd'.repeat(40) },
      signer: f.signer,
      rawReceipt: JSON.stringify(f.envelope),
      shadowAuditRate: 0,
    });
    assert.equal(staleDec.verdict, 'RUN_COLD:tree-sha-mismatch');
    assert.equal(staleDec.skipCold, false);

    // 3. Expired UTC day
    const expiredDec = await evaluateFastLandGate({
      expected: { ...f.expected, utcDay: '2026-12-26' },
      signer: f.signer,
      rawReceipt: JSON.stringify(f.envelope),
      shadowAuditRate: 0,
    });
    assert.equal(expiredDec.verdict, 'RUN_COLD:utc-day-expired');
    assert.equal(expiredDec.skipCold, false);

    // 4. Missing required check bit (e.g. MUTANTS bit dropped)
    const partialMask = ALL_REQUIRED_CHECKS_MASK & ~CHECK_BITS.MUTANTS;
    const partialEnv = signCiProofV2(
      {
        treeSha: TREE_SHA,
        baseSha: BASE_SHA,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: UTC_DAY,
        checksBitmap: partialMask.toString(16),
        verdictsHash: VERDICTS_HASH,
        engineKid: 'gate-kid-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );
    const partialDec = await evaluateFastLandGate({
      expected: f.expected,
      signer: f.signer,
      rawReceipt: JSON.stringify(partialEnv),
      shadowAuditRate: 0,
    });
    assert.equal(partialDec.verdict, 'RUN_COLD:missing-required-check');
    assert.equal(partialDec.skipCold, false);

    // 5. Missing receipt in store
    const missingDec = await evaluateFastLandGate({
      expected: f.expected,
      signer: f.signer,
      store: f.store,
      shadowAuditRate: 0,
    });
    assert.equal(missingDec.verdict, 'RUN_COLD:receipt-missing');
    assert.equal(missingDec.skipCold, false);
  } finally {
    f.cleanup();
  }
});

test('deterministic cold shadow audit forces cold CI at configured rate with reproducible hash buckets', async () => {
  const f = setup();
  try {
    await storeCiProofV2(f.store, f.envelope, { allowEphemeral: true });
    // Rate 1.0 ALWAYS forces shadow audit even with a valid receipt
    const forced = await evaluateFastLandGate({
      expected: f.expected,
      signer: f.signer,
      store: f.store,
      shadowAuditRate: 1,
    });
    assert.equal(forced.verdict, 'RUN_COLD:shadow-audit');
    assert.equal(forced.skipCold, false);
    assert.equal(forced.shadowAudit.triggered, true);

    // Determinism: identical inputs produce identical bucket
    const s1 = sampleColdShadowAudit(f.expected, 0.02);
    const s2 = sampleColdShadowAudit(f.expected, 0.02);
    assert.deepEqual(s1, s2);

    // Statistical sanity over 500 synthetic trees at 2% rate: between 1 and 30 triggers
    let hits = 0;
    for (let i = 0; i < 500; i++) {
      const hex = i.toString(16).padStart(40, '0');
      if (sampleColdShadowAudit({ ...f.expected, treeSha: hex }, 0.02).triggered) hits++;
    }
    assert.ok(hits >= 1 && hits <= 30, `expected ~10 shadow audit hits in 500 trees at 2%, got ${hits}`);

    // Invalid rate fails closed
    const badRate = await evaluateFastLandGate({
      expected: f.expected,
      signer: f.signer,
      store: f.store,
      shadowAuditRate: -0.1,
    });
    assert.equal(badRate.verdict, 'RUN_COLD:invalid-shadow-rate');
    assert.equal(badRate.skipCold, false);
  } finally {
    f.cleanup();
  }
});
