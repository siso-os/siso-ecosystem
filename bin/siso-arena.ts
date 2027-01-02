#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Competitor Killer Arena CLI: runs interleaved ABAB suites, emits siso.arena-receipt/1,
// and enforces the fail-closed p95*1.15 regression ratchet.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseJson } from '../packages/contract/contract.api.ts';
import {
  ARENA_RECEIPT_SCHEMA,
  DEFAULT_MAX_REGRESSION_FACTOR,
  checkRatchet,
  createBedrockSelfSuite,
  createSecretScanSuite,
  isPermissiveLicence,
  runArenaSuite,
  runBedrockRatchetSelfTest,
  validateArenaReceipt,
  type ArenaReceipt,
  type SecretScanSuite,
} from '../packages/bench/arena/index.ts';

const USAGE = [
  'usage: siso arena [--suite bedrock-self|secret-scan] [--rounds N] [--warmup N]',
  '  [--out FILE] [--baseline FILE] [--max-regression N] [--self-test-ratchet] [--json]',
].join(' ') + '\n';

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`invalid ${name}: ${raw}`);
  return n;
}

function parseNonNegInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`invalid ${name}: ${raw}`);
  return n;
}

function readBaseline(filePath: string): ArenaReceipt {
  const parsed: unknown = parseJson(readFileSync(resolve(filePath), 'utf8'));
  const checked = validateArenaReceipt(parsed);
  if (!checked.ok) throw new Error(`invalid baseline receipt (${filePath}): ${checked.error}`);
  return checked.value;
}

export async function main(argv: readonly string[]): Promise<number> {
  let race: SecretScanSuite | null = null;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        suite: { type: 'string', default: 'bedrock-self' },
        rounds: { type: 'string' },
        warmup: { type: 'string' },
        out: { type: 'string' },
        baseline: { type: 'string' },
        'max-regression': { type: 'string' },
        'self-test-ratchet': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });

    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }

    const rounds = parsePositiveInt(values.rounds, 15, '--rounds');
    const warmup = parseNonNegInt(values.warmup, 3, '--warmup');

    if (values['self-test-ratchet']) {
      const selfTest = await runBedrockRatchetSelfTest({ warmupRounds: warmup, measuredRounds: rounds });
      process.stdout.write(`${JSON.stringify({
        schema: ARENA_RECEIPT_SCHEMA,
        mode: 'self-test-ratchet',
        ok: selfTest.ok,
        baseline_sha256: selfTest.baseline.sha256,
        regressed_sha256: selfTest.regressed.sha256,
        ratchet: selfTest.ratchet,
      }, null, 2)}\n`);
      return selfTest.ok ? 0 : 1;
    }

    if (values.suite !== 'bedrock-self' && values.suite !== 'secret-scan') {
      process.stderr.write(`siso arena: unknown suite "${values.suite}" (available: bedrock-self, secret-scan)\n`);
      return 2;
    }

    // secret-scan always warms up on one pass over its cases, and --rounds counts passes.
    if (values.suite === 'secret-scan') race = createSecretScanSuite(parsePositiveInt(values.rounds, 3, '--rounds'));
    const suite = race === null ? createBedrockSelfSuite({ warmupRounds: warmup, measuredRounds: rounds }) : race.suite;
    for (const c of suite.contenders) {
      if (!isPermissiveLicence(c.licence)) {
        process.stderr.write(`siso arena: disallowed contender licence "${c.licence}"\n`);
        return 1;
      }
    }

    const receipt = await runArenaSuite(suite);
    const lost = race?.cases().filter((c) => !c.bedrock || !c.gitleaks) ?? [];
    for (const c of lost) process.stderr.write(`${c.name}: bedrock ${c.bedrock ? 'right' : 'WRONG'}, gitleaks ${c.gitleaks ? 'right' : 'WRONG'}\n`);
    if (values.out) {
      const target = resolve(values.out);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(receipt, null, 2)}\n`);
    }

    if (values.baseline) {
      const factor = values['max-regression'] !== undefined
        ? Number(values['max-regression'])
        : DEFAULT_MAX_REGRESSION_FACTOR;
      const baseline = readBaseline(values.baseline);
      const ratchet = checkRatchet(receipt, baseline, factor);
      process.stdout.write(`${JSON.stringify({ receipt, ratchet }, null, 2)}\n`);
      return ratchet.ok ? 0 : 1;
    }

    if (values.json) {
      process.stdout.write(`${JSON.stringify(receipt)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    }
    return receipt.verdict === 'invalid' ? 1 : 0;
  } catch (err) {
    process.stderr.write(`siso arena: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  } finally {
    race?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
