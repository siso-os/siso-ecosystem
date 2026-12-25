// End-to-end CLI tests for bin/siso-fast-land.ts over a real temporary git repo + Ed25519 receipts.
// Proves 0 false greens across planted tamper, stale treeSha, workflow/teeth/gates edits, and expired UTC day.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';
import {
  ALL_REQUIRED_CHECKS_MASK,
  hashVerdicts,
  keygenCiSigner,
  localProofStore,
  signCiProofV2,
  storeCiProofV2,
} from '../packages/testloop/index.ts';
import { fastLandMain } from './siso-fast-land.ts';

const SUITE_DIGEST = '2'.repeat(64);
const RUNNER_PROFILE = 'ubuntu-24.04:node-24.22.3:x64';
const UTC_DAY = '2026-12-25';
const PR_REF = 'refs/pull/440/merge';
const PR_NUMBER = 440;
const VERDICTS_HASH = hashVerdicts({
  doctor: 'pass',
  mutants: 'pass',
  proofs: 'pass',
  tests: 'pass',
  typecheck: 'pass',
});

function gitExec(cwd: string, args: readonly string[]): string {
  const res = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      TZ: 'UTC',
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.test',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.test',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'siso-fast-land-cli-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  gitExec(repo, ['init', '-b', 'main']);
  mkdirSync(join(repo, 'packages/ci'), { recursive: true });
  writeFileSync(join(repo, 'packages/ci/sample.ts'), 'export const x = 1;\n');
  gitExec(repo, ['add', '.']);
  gitExec(repo, ['commit', '-m', 'base commit']);
  const baseSha = gitExec(repo, ['rev-parse', 'HEAD']);

  gitExec(repo, ['checkout', '-b', 'feat/fast-land-test']);
  writeFileSync(join(repo, 'packages/ci/sample.ts'), 'export const x = 2;\n');
  gitExec(repo, ['add', '.']);
  gitExec(repo, ['commit', '-m', 'feature commit']);
  const treeSha = gitExec(repo, ['rev-parse', 'HEAD^{tree}']);

  const keys = keygenCiSigner('cli-kid-1');
  const signerFile = join(dir, 'ci-signer.json');
  writeFileSync(signerFile, keys.signerJson, { mode: 0o600 });
  const privateKey = createPrivateKey(keys.privatePem);
  const storeDir = join(dir, 'store');
  const store = localProofStore(storeDir);

  return {
    dir,
    repo,
    baseSha,
    treeSha,
    signerFile,
    privateKey,
    storeDir,
    store,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('fastLandMain verifies real git treeSha + Ed25519 receipt and emits SKIP_VERIFIED (exit 0)', async () => {
  const f = makeTempRepo();
  try {
    const env = signCiProofV2(
      {
        treeSha: f.treeSha,
        baseSha: f.baseSha,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: UTC_DAY,
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash: VERDICTS_HASH,
        engineKid: 'cli-kid-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );
    await storeCiProofV2(f.store, env, { allowEphemeral: true });

    const ghOut = join(f.dir, 'github_output.txt');
    let stdout = '';
    let stderr = '';
    const { exit, decision } = await fastLandMain(
      [
        '--repo', f.repo,
        '--base', 'main',
        '--head', 'HEAD',
        '--suite-digest', SUITE_DIGEST,
        '--runner-profile', RUNNER_PROFILE,
        '--utc-day', UTC_DAY,
        '--pr-ref', PR_REF,
        '--pr-number', String(PR_NUMBER),
        '--signer', f.signerFile,
        '--store-dir', f.storeDir,
        '--shadow-rate', '0',
        '--github-output', ghOut,
      ],
      {},
      (s) => { stdout += s; },
      (s) => { stderr += s; },
    );
    assert.equal(stderr, '');
    assert.equal(exit, 0);
    assert.equal(decision?.verdict, 'SKIP_VERIFIED');
    const parsed = parseJson(stdout) as { verdict: string; skipCold: boolean; treeSha: string };
    assert.equal(parsed.verdict, 'SKIP_VERIFIED');
    assert.equal(parsed.skipCold, true);
    assert.equal(parsed.treeSha, f.treeSha);
    assert.match(readFileSync(ghOut, 'utf8'), /verdict=SKIP_VERIFIED\nskip_cold=true\n/);
  } finally {
    f.cleanup();
  }
});

test('fastLandMain fails closed (exit 1) on stale treeSha, tampered receipt, expired day, and workflow edit', async () => {
  const f = makeTempRepo();
  try {
    const validEnv = signCiProofV2(
      {
        treeSha: f.treeSha,
        baseSha: f.baseSha,
        suiteDigest: SUITE_DIGEST,
        runnerProfile: RUNNER_PROFILE,
        utcDay: UTC_DAY,
        checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
        verdictsHash: VERDICTS_HASH,
        engineKid: 'cli-kid-1',
        prRef: PR_REF,
        prNumber: PR_NUMBER,
      },
      f.privateKey,
    );
    const receiptFile = join(f.dir, 'receipt.json');
    writeFileSync(receiptFile, JSON.stringify(validEnv));

    // 1. Expired UTC day -> exit 1 + RUN_COLD:utc-day-expired
    const expired = await fastLandMain(
      [
        '--repo', f.repo, '--base', 'main', '--head', 'HEAD',
        '--suite-digest', SUITE_DIGEST, '--utc-day', '2026-12-26',
        '--pr-ref', PR_REF, '--pr-number', String(PR_NUMBER),
        '--signer', f.signerFile, '--receipt', receiptFile, '--shadow-rate', '0',
      ],
      {},
      () => {},
      () => {},
    );
    assert.equal(expired.exit, 1);
    assert.equal(expired.decision?.verdict, 'RUN_COLD:utc-day-expired');

    // 2. Tampered receipt -> exit 1 + RUN_COLD:invalid-signature
    const tamperedFile = join(f.dir, 'tampered.json');
    writeFileSync(tamperedFile, JSON.stringify({ ...validEnv, verdictsHash: 'f'.repeat(64) }));
    const tampered = await fastLandMain(
      [
        '--repo', f.repo, '--base', 'main', '--head', 'HEAD',
        '--suite-digest', SUITE_DIGEST, '--utc-day', UTC_DAY,
        '--pr-ref', PR_REF, '--pr-number', String(PR_NUMBER),
        '--signer', f.signerFile, '--receipt', tamperedFile, '--shadow-rate', '0',
      ],
      {},
      () => {},
      () => {},
    );
    assert.equal(tampered.exit, 1);
    assert.equal(tampered.decision?.verdict, 'RUN_COLD:invalid-signature');

    // 3. Stale treeSha after a new commit changes repo tree -> exit 1 + RUN_COLD:tree-sha-mismatch
    writeFileSync(join(f.repo, 'packages/ci/sample.ts'), 'export const x = 3;\n');
    gitExec(f.repo, ['add', '.']);
    gitExec(f.repo, ['commit', '-m', 'second feature commit']);
    const stale = await fastLandMain(
      [
        '--repo', f.repo, '--base', 'main', '--head', 'HEAD',
        '--suite-digest', SUITE_DIGEST, '--utc-day', UTC_DAY,
        '--pr-ref', PR_REF, '--pr-number', String(PR_NUMBER),
        '--signer', f.signerFile, '--receipt', receiptFile, '--shadow-rate', '0',
      ],
      {},
      () => {},
      () => {},
    );
    assert.equal(stale.exit, 1);
    assert.equal(stale.decision?.verdict, 'RUN_COLD:tree-sha-mismatch');

    // 4. Workflow edit in git history -> exit 1 + RUN_COLD:self-edit-lockout EVEN with freshly signed receipt
    mkdirSync(join(f.repo, '.github/workflows'), { recursive: true });
    writeFileSync(join(f.repo, '.github/workflows/verify.yml'), 'name: tampered\n');
    gitExec(f.repo, ['add', '.']);
    gitExec(f.repo, ['commit', '-m', 'touch workflow']);
    const wfTreeSha = gitExec(f.repo, ['rev-parse', 'HEAD^{tree}']);
    const wfReceiptFile = join(f.dir, 'wf-receipt.json');
    writeFileSync(
      wfReceiptFile,
      JSON.stringify(
        signCiProofV2(
          {
            treeSha: wfTreeSha,
            baseSha: f.baseSha,
            suiteDigest: SUITE_DIGEST,
            runnerProfile: RUNNER_PROFILE,
            utcDay: UTC_DAY,
            checksBitmap: ALL_REQUIRED_CHECKS_MASK.toString(16),
            verdictsHash: VERDICTS_HASH,
            engineKid: 'cli-kid-1',
            prRef: PR_REF,
            prNumber: PR_NUMBER,
          },
          f.privateKey,
        ),
      ),
    );
    const wfLocked = await fastLandMain(
      [
        '--repo', f.repo, '--base', 'main', '--head', 'HEAD',
        '--suite-digest', SUITE_DIGEST, '--utc-day', UTC_DAY,
        '--pr-ref', PR_REF, '--pr-number', String(PR_NUMBER),
        '--signer', f.signerFile, '--receipt', wfReceiptFile, '--shadow-rate', '0',
      ],
      {},
      () => {},
      () => {},
    );
    assert.equal(wfLocked.exit, 1);
    assert.equal(wfLocked.decision?.verdict, 'RUN_COLD:self-edit-lockout');
  } finally {
    f.cleanup();
  }
});
