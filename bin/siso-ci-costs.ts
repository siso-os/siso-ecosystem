#!/usr/bin/env node
// siso-ci-costs: parse CI test timing logs (siso-test, TAP, node --test, Vitest JSON, Python unittest/ci-run),
// deterministically update test-costs.json, and report uncovered test count & predicted LPT shard skew.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { updateCostsTable } from '../packages/bench/index.ts';

const USAGE =
  'usage: siso ci-costs [--repo DIR] [--table PATH] [--shards N] [--mode direct|ema] [--alpha 0.5] '
  + '[--monotonic] [--min-ms N] [--seed-unknown N] [--prune] [--write] [--json] [logFiles...]\n';

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Expected positive integer for ${name}`);
  return n;
}

function parseAlpha(raw: string | undefined): number {
  if (raw === undefined) return 0.5;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1) throw new Error('Expected --alpha in (0, 1]');
  return n;
}

export function main(argv: readonly string[]): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        repo: { type: 'string', default: '.' },
        table: { type: 'string' },
        shards: { type: 'string' },
        mode: { type: 'string', default: 'direct' },
        alpha: { type: 'string' },
        monotonic: { type: 'boolean', default: false },
        'min-ms': { type: 'string' },
        'seed-unknown': { type: 'string' },
        prune: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const mode = values.mode;
    if (mode !== 'direct' && mode !== 'ema') throw new Error('Expected --mode direct or ema');
    const shards = parsePositiveInt(values.shards, 8, '--shards');
    const minMs = parsePositiveInt(values['min-ms'], 1, '--min-ms');
    const seedUnknownMs = values['seed-unknown'] !== undefined
      ? parsePositiveInt(values['seed-unknown'], 1000, '--seed-unknown')
      : undefined;
    const alpha = parseAlpha(values.alpha);

    const logFiles: string[] = [];
    const logTexts: string[] = [];
    for (const file of positionals) {
      if (file === '-') logTexts.push(readFileSync(0, 'utf8'));
      else logFiles.push(file);
    }

    const res = updateCostsTable({
      repo: values.repo,
      ...(values.table !== undefined && { table: values.table }),
      logFiles,
      logTexts,
      shards,
      mode,
      alpha,
      monotonic: values.monotonic,
      minMs,
      ...(seedUnknownMs !== undefined && { seedUnknownMs }),
      pruneMissing: values.prune,
      write: values.write,
    });

    if (values.json) {
      process.stdout.write(`${JSON.stringify({
        schema: 'siso.ci-costs/1',
        tablePath: res.tablePath,
        entries: Object.keys(res.costs).length,
        matchedFiles: res.matchedFiles,
        before: res.beforeSkew,
        after: res.afterSkew,
        wrote: values.write,
      }, null, 2)}\n`);
    } else {
      const a = res.afterSkew;
      process.stdout.write(
        `ci-costs: ${a.coveredFiles}/${a.totalFiles} covered (${a.coveragePct}%, ${a.uncoveredFiles} uncovered) · `
        + `${res.matchedFiles} measured · ${a.shards}-shard LPT skew ${a.skewRatio}x `
        + `(min ${Math.round(a.minShardMs / 1000)}s / max ${Math.round(a.maxShardMs / 1000)}s / total ${Math.round(a.totalMs / 1000)}s)`
        + `${values.write ? ` · wrote ${res.tablePath}` : ''}\n`,
      );
    }
    return 0;
  } catch (error) {
    process.stderr.write(`siso-ci-costs: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
