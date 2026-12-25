#!/usr/bin/env node
// Prototype GitHub Check-Run verifier and self-test harness for Ed25519 CI proof receipts (siso.ci-proof/2).
//   node bin/siso-ci-proof-v2.ts --self-test
// Runs an ephemeral proto-1 key round-trip through localProofStore + all 6 adversarial tamper vectors
// and emits a machine-readable JSON verdict report (exit 0 only when 6/6 tamper vectors are rejected and < 100 ms).
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_REQUIRED_CHECKS_MASK,
  CHECK_BITS,
  CI_PROOF_V2_SCHEMA,
  evaluateCheckRunV2,
  hashVerdicts,
  receiptKeyV2,
  signCiProofV2,
  storeCiProofV2,
  verifyCiProofV2,
  type CiProofV2Expectation,
  type VerifyV2FailureReason,
} from '../packages/testloop/ci-proof-v2.ts';
import { keygenCiSigner, readCiSigner } from '../packages/testloop/proof-envelope.ts';
import { localProofStore } from '../packages/testloop/proof-store.ts';

interface TamperCaseResult {
  readonly id: number;
  readonly name: string;
  readonly expectedReason: VerifyV2FailureReason;
  readonly actualReason: string;
  readonly rejected: boolean;
  readonly elapsedMs: number;
}

function flipOneBit(sigB64: string): string {
  const buf = Buffer.from(sigB64, 'base64');
  buf[0] = (buf[0] ?? 0) ^ 0x01;
  return buf.toString('base64');
}

async function runSelfTest(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ci-proof-v2-cli-'));
  try {
    const keys = keygenCiSigner('proto-1');
    const signerPath = join(dir, 'ci-signer.json');
    writeFileSync(signerPath, keys.signerJson, { mode: 0o600 });
    const signer = readCiSigner(signerPath);
    if (signer === null) {
      process.stderr.write('siso-ci-proof-v2: failed to load ephemeral proto-1 signer\n');
      return 2;
    }
    const privateKey = createPrivateKey(keys.privatePem);
    const store = localProofStore(join(dir, 'store'));

    const treeSha = '1'.repeat(40);
    const baseSha = '2'.repeat(40);
    const headSha = '3'.repeat(40);
    const suiteDigest = 'a'.repeat(64);
    const runnerProfile = `${process.platform}:${process.arch}:node-${process.versions.node}`;
    const utcDay = new Date().toISOString().slice(0, 10);
    const prRef = 'refs/pull/505/merge';
    const prNumber = 505;
    const verdictsHash = hashVerdicts({
      doctor: 'pass',
      mutants: 'pass',
      proofs: 'pass',
      tests: 'pass',
      typecheck: 'pass',
    });

    const expected: CiProofV2Expectation = {
      treeSha,
      baseSha,
      suiteDigest,
      runnerProfile,
      utcDay,
      requiredChecksMask: ALL_REQUIRED_CHECKS_MASK,
      prRef,
      prNumber,
      changedFiles: ['packages/testloop/example.ts'],
    };

    const valid = signCiProofV2(
      {
        treeSha,
        baseSha,
        suiteDigest,
        runnerProfile,
        utcDay,
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash,
        engineKid: 'proto-1',
        prRef,
        prNumber,
      },
      privateKey,
    );

    await storeCiProofV2(store, valid, { allowEphemeral: true });
    const validRun = await evaluateCheckRunV2(store, headSha, expected, signer);

    // Benchmark 100 pure verify iterations for p50/max latency proof.
    const validRaw = JSON.stringify(valid);
    const timings: number[] = [];
    for (let i = 0; i < 100; i++) {
      const r = verifyCiProofV2(validRaw, expected, signer);
      if (!r.ok) throw new Error(`unexpected failure during benchmark: ${r.reason}`);
      timings.push(r.elapsedMs);
    }
    timings.sort((a, b) => a - b);
    const p50Ms = timings[Math.floor(timings.length / 2)] ?? 0;
    const maxMs = timings[timings.length - 1] ?? 0;

    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const expired = signCiProofV2(
      {
        treeSha,
        baseSha,
        suiteDigest,
        runnerProfile,
        utcDay: yesterday,
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash,
        engineKid: 'proto-1',
        prRef,
        prNumber,
      },
      privateKey,
    );
    const droppedBit = signCiProofV2(
      {
        treeSha,
        baseSha,
        suiteDigest,
        runnerProfile,
        utcDay,
        checksBitmap: (ALL_REQUIRED_CHECKS_MASK & ~CHECK_BITS.MUTANTS).toString(16),
        verdictsHash,
        engineKid: 'proto-1',
        prRef,
        prNumber,
      },
      privateKey,
    );

    const key = receiptKeyV2(treeSha, suiteDigest, runnerProfile);
    const lockoutRun = await evaluateCheckRunV2(
      store,
      headSha,
      { ...expected, changedFiles: ['packages/testloop/example.ts', '.github/workflows/verify.yml'] },
      signer,
      key,
    );

    const rawCases: readonly { readonly id: number; readonly name: string; readonly expectedReason: VerifyV2FailureReason; readonly run: () => ReturnType<typeof verifyCiProofV2> }[] = [
      {
        id: 1,
        name: '1-bit signature flip',
        expectedReason: 'invalid-signature',
        run: () => verifyCiProofV2(JSON.stringify({ ...valid, sig: flipOneBit(valid.sig) }), expected, signer),
      },
      {
        id: 2,
        name: '1-byte treeSha mismatch',
        expectedReason: 'tree-sha-mismatch',
        run: () => verifyCiProofV2(validRaw, { ...expected, treeSha: `f${treeSha.slice(1)}` }, signer),
      },
      {
        id: 3,
        name: 'PR-number/ref forgery',
        expectedReason: 'pr-ref-mismatch',
        run: () => verifyCiProofV2(validRaw, { ...expected, prRef: 'refs/pull/999/merge', prNumber: 999 }, signer),
      },
      {
        id: 4,
        name: 'expired utcDay',
        expectedReason: 'utc-day-expired',
        run: () => verifyCiProofV2(JSON.stringify(expired), expected, signer),
      },
      {
        id: 5,
        name: 'dropped required check bit',
        expectedReason: 'missing-required-check',
        run: () => verifyCiProofV2(JSON.stringify(droppedBit), expected, signer),
      },
      {
        id: 6,
        name: 'edit to .github/workflows/verify.yml (self-edit lockout)',
        expectedReason: 'self-edit-lockout',
        run: () => lockoutRun.result,
      },
    ];

    const tamperResults: TamperCaseResult[] = rawCases.map((c) => {
      const r = c.run();
      const actualReason = r.ok ? 'FALSE_GREEN' : r.reason;
      return {
        id: c.id,
        name: c.name,
        expectedReason: c.expectedReason,
        actualReason,
        rejected: !r.ok && r.reason === c.expectedReason,
        elapsedMs: r.elapsedMs,
      };
    });

    const rejectedCount = tamperResults.filter((t) => t.rejected).length;
    const falseGreens = tamperResults.filter((t) => t.actualReason === 'FALSE_GREEN').length;
    const under100Ms = validRun.result.elapsedMs < 100 && maxMs < 100 && tamperResults.every((t) => t.elapsedMs < 100);
    const pass = validRun.result.ok && validRun.checkRun.conclusion === 'success' && rejectedCount === 6 && falseGreens === 0 && under100Ms;

    const summary = {
      schema: CI_PROOF_V2_SCHEMA,
      engineKid: 'proto-1',
      runnerProfile,
      validCheckRun: validRun.checkRun,
      lockoutCheckRun: lockoutRun.checkRun,
      latencyMs: { validStoreAndVerify: validRun.result.elapsedMs, verifyP50: p50Ms, verifyMax100: maxMs },
      tamperRejected: `${rejectedCount}/6`,
      falseGreens,
      pass,
      cases: tamperResults,
    };

    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return pass ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes('--self-test')) {
  process.exitCode = await runSelfTest();
} else {
  process.stderr.write('usage: node bin/siso-ci-proof-v2.ts --self-test\n');
  process.exitCode = 2;
}
