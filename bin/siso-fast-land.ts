#!/usr/bin/env node
// siso-fast-land: fail-closed siso.ci-proof/2 CI fast-path gate verifying Ed25519 receipts against git treeSha.
// Prints JSON verdict (SKIP_VERIFIED vs RUN_COLD:<reason>). Exit: 0 SKIP_VERIFIED (or --soft-exit), 1 RUN_COLD, 2 usage.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ALL_REQUIRED_CHECKS_MASK,
  DEFAULT_SHADOW_AUDIT_RATE,
  evaluateFastLandGate,
  localProofStore,
  readCiSigner,
  readProofStore,
  type CiProofV2Expectation,
  type FastLandDecision,
} from '../packages/testloop/ci-proof-gate.api.ts';

const USAGE = [
  'usage: siso-fast-land.ts --suite-digest <64-hex> [--repo DIR] [--head REF] [--base REF]',
  '  [--tree-sha <40-hex>] [--base-sha <40-hex>] [--runner-profile STR] [--utc-day YYYY-MM-DD]',
  '  [--pr-ref REF] [--pr-number N] [--required-mask HEX] [--changed PATH]...',
  '  [--signer FILE] [--receipt FILE | --store-dir DIR] [--shadow-rate 0.02]',
  '  [--github-output FILE] [--soft-exit]',
].join('\n');

const GIT_TIMEOUT_MS = 15_000;

function git(repo: string, args: readonly string[]): string | null {
  const res = spawnSync('git', [...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

function resolveGitContext(
  repo: string,
  headRef: string,
  baseRef: string,
  explicitTree: string | undefined,
  explicitBase: string | undefined,
  explicitChanged: readonly string[] | undefined,
): { readonly treeSha: string; readonly baseSha: string; readonly changedFiles: readonly string[] } {
  const treeSha = explicitTree ?? git(repo, ['rev-parse', `${headRef}^{tree}`]) ?? '';
  const baseSha = explicitBase
    ?? git(repo, ['merge-base', baseRef, headRef])
    ?? git(repo, ['rev-parse', baseRef])
    ?? '';
  let changedFiles: readonly string[];
  if (explicitChanged && explicitChanged.length > 0) {
    changedFiles = explicitChanged;
  } else if (baseSha) {
    const raw = git(repo, ['diff', '--name-only', `${baseSha}..${headRef}`]);
    changedFiles = raw === null ? ['__git_diff_failed__/.github/workflows/unknown.yml'] : raw.split('\n').filter(Boolean);
  } else {
    // Fail closed if diff cannot be determined.
    changedFiles = ['.github/workflows/unknown-diff.yml'];
  }
  return { treeSha, baseSha, changedFiles };
}

export async function fastLandMain(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  out: (s: string) => void = (s) => { process.stdout.write(s); },
  err: (s: string) => void = (s) => { process.stderr.write(s); },
): Promise<{ readonly exit: number; readonly decision: FastLandDecision | null }> {
  let values: {
    readonly repo: string;
    readonly head: string;
    readonly base: string;
    readonly 'tree-sha'?: string;
    readonly 'base-sha'?: string;
    readonly 'suite-digest'?: string;
    readonly 'runner-profile': string;
    readonly 'utc-day'?: string;
    readonly 'pr-ref'?: string;
    readonly 'pr-number'?: string;
    readonly 'required-mask'?: string;
    readonly changed?: readonly string[];
    readonly signer?: string;
    readonly receipt?: string;
    readonly 'store-dir'?: string;
    readonly 'shadow-rate'?: string;
    readonly 'github-output'?: string;
    readonly 'soft-exit': boolean;
    readonly help: boolean;
  };
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string', default: '.' },
        head: { type: 'string', default: 'HEAD' },
        base: { type: 'string', default: 'origin/main' },
        'tree-sha': { type: 'string' },
        'base-sha': { type: 'string' },
        'suite-digest': { type: 'string' },
        'runner-profile': { type: 'string', default: 'ubuntu-24.04:node-24.22.3:x64' },
        'utc-day': { type: 'string' },
        'pr-ref': { type: 'string' },
        'pr-number': { type: 'string' },
        'required-mask': { type: 'string' },
        changed: { type: 'string', multiple: true },
        signer: { type: 'string' },
        receipt: { type: 'string' },
        'store-dir': { type: 'string' },
        'shadow-rate': { type: 'string' },
        'github-output': { type: 'string' },
        'soft-exit': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values;
  } catch (e) {
    err(`siso-fast-land: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return { exit: 2, decision: null };
  }

  if (values.help) {
    out(`${USAGE}\n`);
    return { exit: 0, decision: null };
  }

  const suiteDigest = values['suite-digest'] ?? env['SISO_SUITE_DIGEST'] ?? '';
  if (!suiteDigest) {
    err(`siso-fast-land: --suite-digest (or SISO_SUITE_DIGEST) is required\n${USAGE}\n`);
    return { exit: 2, decision: null };
  }

  const repo = resolve(values.repo);
  const gitCtx = resolveGitContext(
    repo,
    values.head,
    values.base,
    values['tree-sha'],
    values['base-sha'],
    values.changed,
  );

  const utcDay = values['utc-day'] ?? new Date().toISOString().slice(0, 10);
  const prRef = values['pr-ref'] ?? env['GITHUB_REF'] ?? 'refs/pull/0/merge';
  const rawPrNum = values['pr-number'] ?? env['SISO_PR_NUMBER'] ?? '0';
  const prNumber = /^\d+$/.test(rawPrNum) ? Number(rawPrNum) : -1;

  let requiredChecksMask = ALL_REQUIRED_CHECKS_MASK;
  if (values['required-mask'] !== undefined) {
    if (!/^[a-f0-9]{1,16}$/i.test(values['required-mask'])) {
      err(`siso-fast-land: invalid --required-mask "${values['required-mask']}"\n`);
      return { exit: 2, decision: null };
    }
    requiredChecksMask = BigInt(`0x${values['required-mask']}`);
  }

  const rawRate = values['shadow-rate'] ?? env['SISO_SHADOW_AUDIT_RATE'];
  const shadowAuditRate = rawRate === undefined ? DEFAULT_SHADOW_AUDIT_RATE : Number(rawRate);

  const signerPath = values.signer ?? env['SISO_CI_SIGNER_FILE'];
  const signer = signerPath ? readCiSigner(resolve(repo, signerPath)) : null;

  let rawReceipt: Buffer | null | undefined;
  if (values.receipt !== undefined) {
    const receiptPath = resolve(repo, values.receipt);
    rawReceipt = existsSync(receiptPath) ? readFileSync(receiptPath) : null;
  }

  const store = values['store-dir'] !== undefined
    ? localProofStore(resolve(repo, values['store-dir']))
    : readProofStore(env);

  const expected: CiProofV2Expectation = {
    treeSha: gitCtx.treeSha,
    baseSha: gitCtx.baseSha,
    suiteDigest,
    runnerProfile: values['runner-profile'],
    utcDay,
    requiredChecksMask,
    prRef,
    prNumber,
    changedFiles: gitCtx.changedFiles,
  };

  const decision = await evaluateFastLandGate({
    expected,
    signer,
    ...(rawReceipt !== undefined ? { rawReceipt } : {}),
    store,
    shadowAuditRate,
  });

  out(`${JSON.stringify(decision)}\n`);

  const ghOut = values['github-output'] ?? env['GITHUB_OUTPUT'];
  if (ghOut) {
    appendFileSync(
      ghOut,
      `verdict=${decision.verdict}\nskip_cold=${String(decision.skipCold)}\nreason=${decision.reason}\n`,
      'utf8',
    );
  }

  const exit = decision.skipCold || values['soft-exit'] ? 0 : 1;
  return { exit, decision };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { exit } = await fastLandMain(process.argv.slice(2));
  process.exitCode = exit;
}
