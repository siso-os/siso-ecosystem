#!/usr/bin/env node
// siso-bench: time the hot developer/agent commands against packages/bench/budgets.json.
// Usage: siso-bench [--check] [--json] [--only a,b] [--runs N] [--multiplier F] [--ledger FILE] [--budgets FILE]
// Exit: 0 all within budget, 1 any budget breach or non-zero command exit, 2 usage error.
import { arch, platform } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseArgs as parse } from 'node:util';
import {
  BenchUsageError, appendLedger, evaluateBudgets, loadBudgets, runBenchmarks, treeSha,
} from '../runner.ts';
import type { BenchResult, Budget, Regression } from '../runner.ts';

const ROOT = resolve(dirname(import.meta.filename), '../../..');

interface Args {
  readonly check: boolean; readonly json: boolean; readonly only: readonly string[]; readonly runs: number
  readonly multiplier: number; readonly ledger: string; readonly budgets: string
}

function parseArgs(argv: readonly string[]): Args {
  let v;
  try {
    ({ values: v } = parse({ args: [...argv], options: {
      check: { type: 'boolean' }, json: { type: 'boolean' }, only: { type: 'string' }, runs: { type: 'string' },
      multiplier: { type: 'string' }, ledger: { type: 'string' }, budgets: { type: 'string' },
    } }));
  } catch (e) { throw new BenchUsageError(e instanceof Error ? e.message : String(e)); }
  const runs = Number(v.runs ?? 3), multiplier = Number(v.multiplier ?? 1);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new BenchUsageError('--runs must be an integer >= 1');
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new BenchUsageError('--multiplier must be a number > 0');
  const only = (v.only ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  return { check: v.check === true, json: v.json === true, only, runs, multiplier, ledger: v.ledger === undefined ? '' : resolve(v.ledger),
    budgets: resolve(v.budgets ?? resolve(ROOT, 'packages/bench/budgets.json')) };
}

function select(all: readonly Budget[], only: readonly string[]): Budget[] {
  if (only.length === 0) return [...all];
  const known = new Set(all.map((b) => b.id));
  const missing = only.filter((id) => !known.has(id));
  if (missing.length > 0) throw new BenchUsageError(`unknown benchmark id(s): ${missing.join(', ')} (known: ${[...known].join(', ')})`);
  return all.filter((b) => only.includes(b.id));
}

function table(results: readonly BenchResult[], budgets: readonly Budget[], regressions: readonly Regression[], multiplier: number): string {
  const byId = new Map(budgets.map((b) => [b.id, b]));
  const bad = new Set(regressions.map((r) => r.id));
  const rows = [['ID', 'p50 ms', 'p95 ms', 'budget ms', 'tokens', 'status']];
  for (const r of results) {
    const b = byId.get(r.id);
    const budget = b === undefined ? '-' : `${Math.round(b.maxP50Ms * multiplier)}/${Math.round(b.maxP95Ms * multiplier)}`;
    const tokens = b === undefined ? String(r.tokens) : `${r.tokens}/${b.maxTokens}`;
    rows.push([r.id, r.p50Ms.toFixed(1), r.p95Ms.toFixed(1), budget, tokens, bad.has(r.id) ? 'FAIL' : 'PASS']);
  }
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((row) => (row[c] ?? '').length))) ?? [];
  return rows.map((row) => row.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join(' | ').trimEnd()).join('\n');
}

export function main(argv: readonly string[]): number {
  let args: Args;
  let chosen: Budget[];
  try {
    args = parseArgs(argv);
    chosen = select(loadBudgets(args.budgets), args.only);
  } catch (error: unknown) {
    console.error(`siso-bench: ${error instanceof Error ? error.message : String(error)}`);
    console.error('usage: siso-bench [--check] [--json] [--only a,b] [--runs N] [--multiplier F] [--ledger FILE] [--budgets FILE]');
    return 2;
  }
  const results = runBenchmarks(chosen, { root: ROOT, runs: args.runs });
  const regressions = evaluateBudgets(results, chosen, args.multiplier);
  if (args.ledger !== '') {
    appendLedger(args.ledger, {
      schema: 'siso.bench-run/1', platform: platform(), arch: arch(), treeSha: treeSha(ROOT),
      timestamp: new Date().toISOString(), multiplier: args.multiplier, results, regressions,
    });
  }
  const ok = regressions.length === 0;
  if (args.json) {
    console.log(JSON.stringify({ schema: 'siso.bench-report/1', ok, multiplier: args.multiplier, results, regressions }, null, 2));
  } else {
    console.log(table(results, chosen, regressions, args.multiplier));
    for (const r of regressions) {
      console.log(`REGRESSION ${r.id} ${r.stat}: measured ${r.measured} > budget ${r.budget} (+${r.delta}${r.metric === 'ms' ? ' ms' : ''})`);
    }
    console.log(ok ? `siso-bench: PASS (${results.length} benchmarks, x${args.multiplier})` : `siso-bench: FAIL (${regressions.length} breaches)`);
  }
  // --check names the CI contract; the exit code carries the verdict either way so an agent cannot miss a breach.
  return ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
