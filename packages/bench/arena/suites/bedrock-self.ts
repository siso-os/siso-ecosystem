// SPDX-License-Identifier: MIT
// Fast (<2s) self-contained Arena suite benchmarking Bedrock's findSecrets + lexJs (used by test-graph)
// against naive baseline implementations, plus a planted-slowdown ratchet self-test.
import { findSecrets, SECRET_RULES } from '../../../contract/contract.api.ts';
import { lexJs } from '../../../scan/index.ts';
import { runArenaSuite, type RunArenaOptions } from '../runner.ts';
import {
  checkRatchet,
  DEFAULT_MAX_REGRESSION_FACTOR,
  type ArenaReceipt,
  type ArenaSuite,
  type RatchetResult,
} from '../schema.ts';

export interface BedrockSelfOptions {
  readonly warmupRounds?: number;
  readonly measuredRounds?: number;
  readonly subjectWorkFactor?: number;
  readonly corpusMultiplier?: number;
  readonly runOptions?: RunArenaOptions;
}

export interface RatchetSelfTestResult {
  readonly ok: boolean;
  readonly baseline: ArenaReceipt;
  readonly regressed: ArenaReceipt;
  readonly ratchet: RatchetResult;
}

interface Corpus {
  readonly payloads: readonly string[];
  readonly modules: readonly string[];
  readonly expectedSecrets: number;
  readonly expectedModules: number;
  readonly totalBytes: number;
}

function buildSyntheticCorpus(multiplier: number): Corpus {
  const synthToken = ['ghp', '_'].join('') + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
  const payloads: string[] = [];
  for (let i = 0; i < 40 * multiplier; i++) {
    payloads.push(
      `event=${String(i)} status=ok route=/api/orders duration_ms=${String(12 + (i % 7))} cache=hit region=eu-west`,
    );
  }
  payloads.push(`audit_note: synthetic_token=${synthToken} end`);

  const baseModule = [
    '// Module header comment with "quoted string" and import { fake } from "./nope.ts";',
    "import { ok, err } from '../contract/index.ts';",
    "import { parseJson } from '../contract/contract.api.ts';",
    'export function compute(raw: string): number {',
    '  /* block comment containing import { ignored } from "./ignored.ts" */',
    '  const label = "import from \'./string-literal.ts\'";',
    '  const parsed = parseJson(raw);',
    '  return parsed !== null && label.length > 0 ? ok(1).ok ? 1 : 0 : err("bad").ok ? 0 : 1;',
    '}',
  ].join('\n');

  const modules: string[] = [];
  for (let i = 0; i < 12 * multiplier; i++) {
    modules.push(`${baseModule}\nexport const idx_${String(i)} = ${String(i)};\n`);
  }

  let totalBytes = 0;
  for (const p of payloads) totalBytes += Buffer.byteLength(p);
  for (const m of modules) totalBytes += Buffer.byteLength(m);
  return {
    payloads,
    modules,
    expectedSecrets: 1,
    expectedModules: modules.length,
    totalBytes,
  };
}

/** Naive baseline: recompiles every secret regex per payload (no pre-filter) and runs multi-pass regex stripping. */
function naiveScanAndLex(corpus: Corpus): boolean {
  let secretHits = 0;
  for (const payload of corpus.payloads) {
    for (const rule of SECRET_RULES) {
      const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
      for (const match of payload.matchAll(re)) {
        if (match[0].length > 0) secretHits += 1;
      }
    }
  }
  let modulesScanned = 0;
  for (const src of corpus.modules) {
    // Naive multi-pass character + regex line cleanup to mirror an unoptimized JS/TS scanner.
    const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
    const lines = noBlock.split('\n');
    let importLines = 0;
    for (const line of lines) {
      const stripped = line
        .replace(/\/\/[^\n]*/g, '')
        .replace(/'(?:\\.|[^'\\])*'/g, "''")
        .replace(/"(?:\\.|[^"\\])*"/g, '""');
      if (/\bimport\b/.test(stripped)) importLines += 1;
    }
    if (importLines >= 2) modulesScanned += 1;
  }
  return secretHits === corpus.expectedSecrets && modulesScanned === corpus.expectedModules;
}

/** Bedrock kernel path: real pre-filtered findSecrets + single-pass lexJs used by testloop/graph.ts. */
function bedrockScanAndLex(corpus: Corpus, workFactor: number): boolean {
  let allValid = true;
  for (let rep = 0; rep < workFactor; rep++) {
    let secretHits = 0;
    for (const payload of corpus.payloads) {
      secretHits += findSecrets(payload).length;
    }
    let modulesScanned = 0;
    for (const src of corpus.modules) {
      const lexed = lexJs(src, false);
      if (lexed.code.includes('import') && lexed.literals.length > 0) {
        modulesScanned += 1;
      }
    }
    if (secretHits !== corpus.expectedSecrets || modulesScanned !== corpus.expectedModules) {
      allValid = false;
    }
  }
  return allValid;
}

/** Create the fast self-contained `bedrock-self` ArenaSuite. */
export function createBedrockSelfSuite(options: BedrockSelfOptions = {}): ArenaSuite {
  const warmupRounds = options.warmupRounds ?? 3;
  const measuredRounds = options.measuredRounds ?? 15;
  const workFactor = Math.max(1, Math.trunc(options.subjectWorkFactor ?? 1));
  const multiplier = Math.max(1, Math.trunc(options.corpusMultiplier ?? 2));
  const corpus = buildSyntheticCorpus(multiplier);

  return {
    suite_id: 'bedrock-self',
    description: 'Benchmarks Bedrock findSecrets + lexJs (test-graph lexer) against naive regex baselines.',
    warmup_rounds: warmupRounds,
    measured_rounds: measuredRounds,
    tie_band_pct: 0.05,
    contenders: [
      {
        name: 'bedrock-kernel',
        version: '0.1.0',
        licence: 'MIT',
        kind: 'subject',
        size_bytes: corpus.totalBytes,
        runner: () => bedrockScanAndLex(corpus, workFactor),
      },
      {
        name: 'naive-baseline',
        version: '0.1.0',
        licence: 'MIT',
        kind: 'competitor',
        size_bytes: corpus.totalBytes,
        runner: () => naiveScanAndLex(corpus),
      },
    ],
  };
}

/** Execute the `bedrock-self` suite and return its validated `siso.arena-receipt/1`. */
export async function runBedrockSelfSuite(options: BedrockSelfOptions = {}): Promise<ArenaReceipt> {
  return runArenaSuite(createBedrockSelfSuite(options), options.runOptions);
}

/**
 * Plant a deterministic CPU slowdown (8x subject work after JIT pre-warm) against a clean baseline
 * and prove `checkRatchet(..., 1.15)` fails closed with `p95_regression`.
 */
export async function runBedrockRatchetSelfTest(options: BedrockSelfOptions = {}): Promise<RatchetSelfTestResult> {
  const corpusMultiplier = Math.max(6, options.corpusMultiplier ?? 6);
  const baseOpts: BedrockSelfOptions = {
    warmupRounds: Math.max(5, options.warmupRounds ?? 5),
    measuredRounds: Math.max(25, options.measuredRounds ?? 25),
    corpusMultiplier,
    ...(options.runOptions !== undefined ? { runOptions: options.runOptions } : {}),
  };
  // Pre-warm V8 JIT before baseline measurement so baseline never pays cold-compile overhead.
  await runBedrockSelfSuite({ warmupRounds: 2, measuredRounds: 4, corpusMultiplier });
  const baseline = await runBedrockSelfSuite({ ...baseOpts, subjectWorkFactor: 1 });
  const regressed = await runBedrockSelfSuite({ ...baseOpts, subjectWorkFactor: 8 });
  const ratchet = checkRatchet(regressed, baseline, DEFAULT_MAX_REGRESSION_FACTOR);
  const caught = !ratchet.ok && ratchet.failures.some((f) => f.code === 'p95_regression');
  return { ok: caught, baseline, regressed, ratchet };
}
