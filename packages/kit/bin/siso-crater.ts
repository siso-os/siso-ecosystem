#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Standalone CLI for Bedrock Crater: runs external downstream consumer manifest checks
// (base vs candidate) and optionally Bedrock's 5 built-in disposable archetypes.
// Exit codes: 0 = ALLOW, 1 = BLOCK, 2 = invalid input / usage error.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { writeFileWhole } from '../../contract/contract.api.ts';
import { canonicalJson } from '../../contract/reliability.api.ts';
import { runCrater } from '../crater.ts';
import {
  CraterInputError,
  loadCraterManifest,
  runConsumerManifestCrater,
  type CraterReceipt,
} from '../crater-consumers.ts';

const USAGE = [
  'Usage: siso-crater --manifest <path> --base <dir> --candidate <dir> [options]',
  '',
  'Options:',
  '  --manifest <path>        Path to siso.crater-manifest/1 JSON file (required)',
  '  --base <dir>             Path to baseline revision directory (required)',
  '  --candidate <dir>        Path to candidate revision directory (required)',
  '  --with-archetypes        Also run Bedrock Crater built-in 5 disposable archetypes against candidate',
  '  --json                   Emit deterministic siso.crater-receipt/1 JSON to stdout',
  '  --fail-fast              Stop immediately after the first blocking failure',
  '  --strict-baseline        Also block on PRE_EXISTING_FAIL for required consumers',
  '  --base-sha <sha>         Explicit base revision SHA label',
  '  --candidate-sha <sha>    Explicit candidate revision SHA label',
  '  --out <path>             Write canonical JSON receipt to a file atomically',
  '  -h, --help               Show this help text',
  '',
  'Exit codes: 0 = ALLOW, 1 = BLOCK, 2 = invalid input',
].join('\n');

export function formatHumanReceipt(receipt: CraterReceipt): string {
  const lines: string[] = [
    `CRATER GATE: ${receipt.verdict}`,
    `  baseSha:      ${receipt.baseSha}`,
    `  candidateSha: ${receipt.candidateSha}`,
    `  summary:      executed=${String(receipt.summary.executed)}/${String(receipt.summary.total)} ` +
      `pass=${String(receipt.summary.passed)} fixed=${String(receipt.summary.fixed)} ` +
      `regression=${String(receipt.summary.regressions)} preExistingFail=${String(receipt.summary.preExistingFails)} ` +
      `timeout=${String(receipt.summary.timeouts)} setupError=${String(receipt.summary.setupErrors)} ` +
      `archetypeFail=${String(receipt.summary.archetypeFailures)} skipped=${String(receipt.summary.skippedByFailFast)}`,
  ];

  if (receipt.archetypes !== undefined) {
    lines.push(`  archetypes:   ${receipt.archetypes.ok ? 'PASS' : 'FAIL'} (${String(receipt.archetypes.checks.length)} checks)`);
    for (const check of receipt.archetypes.checks) {
      lines.push(`    - [${check.ok ? 'PASS' : 'FAIL'}] ${check.id}: ${check.detail}`);
    }
  }

  for (const c of receipt.consumers) {
    const tag = c.blocking ? `BLOCK:${c.blockReason ?? 'BLOCK'}` : 'OK';
    const baseExit = c.base.exitCode === null ? c.base.status : String(c.base.exitCode);
    const candExit = c.candidate.exitCode === null ? c.candidate.status : String(c.candidate.exitCode);
    lines.push(
      `  - [${c.outcome}] ${c.id} (${tag}, required=${String(c.required)}, ` +
        `base=${baseExit}/${String(c.base.durationMs)}ms, candidate=${candExit}/${String(c.candidate.durationMs)}ms)`,
    );
    if (c.outcome !== 'PASS') {
      lines.push(`      ${c.note}`);
    }
  }

  if (receipt.summary.blockingConsumers.length > 0) {
    lines.push(`  blocking:     ${receipt.summary.blockingConsumers.join(', ')}`);
  }
  if (receipt.summary.preExistingFailConsumers.length > 0) {
    lines.push(`  warnings:     pre-existing baseline failures in ${receipt.summary.preExistingFailConsumers.join(', ')}`);
  }
  lines.push(`  receiptSha:   ${receipt.sha256}`);
  return lines.join('\n');
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let values: {
    manifest?: string;
    base?: string;
    candidate?: string;
    'with-archetypes'?: boolean;
    json?: boolean;
    'fail-fast'?: boolean;
    'strict-baseline'?: boolean;
    'base-sha'?: string;
    'candidate-sha'?: string;
    out?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        manifest: { type: 'string' },
        base: { type: 'string' },
        candidate: { type: 'string' },
        'with-archetypes': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'fail-fast': { type: 'boolean', default: false },
        'strict-baseline': { type: 'boolean', default: false },
        'base-sha': { type: 'string' },
        'candidate-sha': { type: 'string' },
        out: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`siso-crater: invalid arguments: ${msg}\n${USAGE}\n`);
    return 2;
  }

  if (values.help === true) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (positionals.length > 0) {
    process.stderr.write(`siso-crater: unexpected positional arguments\n${USAGE}\n`);
    return 2;
  }

  const manifestPath = values.manifest?.trim() ?? '';
  const baseDir = values.base?.trim() ?? '';
  const candidateDir = values.candidate?.trim() ?? '';

  if (manifestPath.length === 0 || baseDir.length === 0 || candidateDir.length === 0) {
    process.stderr.write('siso-crater: --manifest, --base, and --candidate are all required\n');
    return 2;
  }

  try {
    const { manifest, manifestDir } = loadCraterManifest(manifestPath);
    const withArchetypes = values['with-archetypes'] === true;
    const receipt = await runConsumerManifestCrater(manifest, {
      baseDir,
      candidateDir,
      manifestDir,
      failFast: values['fail-fast'] === true,
      strictBaseline: values['strict-baseline'] === true,
      ...(withArchetypes ? { archetypeRunner: () => runCrater(candidateDir) } : {}),
      ...(values['base-sha'] !== undefined ? { baseSha: values['base-sha'] } : {}),
      ...(values['candidate-sha'] !== undefined ? { candidateSha: values['candidate-sha'] } : {}),
    });

    if (values.out !== undefined && values.out.trim().length > 0) {
      writeFileWhole(values.out.trim(), `${canonicalJson(receipt)}\n`);
    }

    if (values.json === true) {
      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatHumanReceipt(receipt)}\n`);
    }

    return receipt.verdict === 'ALLOW' ? 0 : 1;
  } catch (error) {
    if (error instanceof CraterInputError) {
      process.stderr.write(`siso-crater: invalid input: ${error.message}\n`);
      return 2;
    }
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`siso-crater: fatal error: ${msg}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`siso-crater: unhandled error: ${msg}\n`);
    process.exitCode = 1;
  }
}
