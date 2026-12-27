#!/usr/bin/env node
// siso-bench: time hot developer/agent commands against budgets.json, or enforce monotonic infra/CI ratchets (--ratchet).
// Usage:
//   siso-bench [--check] [--json] [--only a,b] [--runs N] [--multiplier F] [--ledger FILE] [--budgets FILE]
//   siso-bench --ratchet [--check|--update] [--file FILE] [--telemetry-dir DIR] [--repo DIR] [--json]
// Exit: 0 all within budget/ratchet, 1 any breach/regression/probe failure, 2 usage error.
import { arch, platform } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseArgs as parse } from 'node:util';
import {
  evaluateRatchet, formatRatchetTable, loadRatchetRegistry, loadTelemetryMetrics, probeRepoMetrics, saveRatchetRegistry,
} from '../ratchet.ts';
import {
  BenchUsageError, appendLedger, evaluateBudgets, loadBudgets, runBenchmarks, treeSha,
} from '../runner.ts';
import type { BenchResult, Budget, Regression } from '../runner.ts';

const ROOT = resolve(dirname(import.meta.filename), '../../..');
const USAGE_BUDGET = 'usage: siso-bench [--check] [--json] [--only a,b] [--runs N] [--multiplier F] [--ledger FILE] [--budgets FILE]';
const USAGE_RATCHET = 'usage: siso-bench --ratchet [--check|--update] [--file FILE] [--telemetry-dir DIR] [--repo DIR] [--json]';

interface BudgetArgs {
  readonly mode: 'budget'; readonly check: boolean; readonly json: boolean; readonly only: readonly string[];
  readonly runs: number; readonly multiplier: number; readonly ledger: string; readonly budgets: string;
}
interface RatchetArgs {
  readonly mode: 'ratchet'; readonly check: boolean; readonly update: boolean; readonly json: boolean;
  readonly file: string; readonly telemetryDir: string; readonly repo: string;
}
type Args = BudgetArgs | RatchetArgs;

function parseArgs(argv: readonly string[]): Args {
  let v;
  try {
    ({ values: v } = parse({ args: [...argv], options: {
      ratchet: { type: 'boolean' }, check: { type: 'boolean' }, update: { type: 'boolean' }, json: { type: 'boolean' },
      file: { type: 'string' }, 'telemetry-dir': { type: 'string' }, repo: { type: 'string' },
      only: { type: 'string' }, runs: { type: 'string' }, multiplier: { type: 'string' }, ledger: { type: 'string' }, budgets: { type: 'string' },
    } }));
  } catch (e) { throw new BenchUsageError(e instanceof Error ? e.message : String(e)); }
  if (v.ratchet === true) {
    if (v.check === true && v.update === true) throw new BenchUsageError('choose --check or --update, not both');
    if (v.only !== undefined || v.runs !== undefined || v.multiplier !== undefined || v.ledger !== undefined || v.budgets !== undefined) {
      throw new BenchUsageError('budget flags (--only/--runs/--multiplier/--ledger/--budgets) cannot be combined with --ratchet');
    }
    return {
      mode: 'ratchet', check: v.check === true, update: v.update === true, json: v.json === true,
      file: resolve(v.file ?? resolve(ROOT, 'packages/bench/infra-ratchets.json')),
      telemetryDir: v['telemetry-dir'] === undefined ? '' : resolve(v['telemetry-dir']),
      repo: resolve(v.repo ?? ROOT),
    };
  }
  if (v.update === true || v.file !== undefined || v['telemetry-dir'] !== undefined || v.repo !== undefined) {
    throw new BenchUsageError('--update, --file, --telemetry-dir, and --repo require --ratchet');
  }
  const runs = Number(v.runs ?? 3), multiplier = Number(v.multiplier ?? 1);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new BenchUsageError('--runs must be an integer >= 1');
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new BenchUsageError('--multiplier must be a number > 0');
  const only = (v.only ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  return { mode: 'budget', check: v.check === true, json: v.json === true, only, runs, multiplier,
    ledger: v.ledger === undefined ? '' : resolve(v.ledger),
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

function runRatchetCli(args: RatchetArgs): number {
  let registry;
  try { registry = loadRatchetRegistry(args.file); }
  catch (error: unknown) {
    console.error(`siso-bench --ratchet: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  let measured: Record<string, number>;
  try {
    measured = {
      ...probeRepoMetrics(args.repo, registry.probes),
      ...(args.telemetryDir !== '' ? loadTelemetryMetrics(args.telemetryDir) : {}),
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    if (args.json) {
      console.log(JSON.stringify({ schema: 'siso.bench-ratchet-report/1', ok: false, file: args.file, error: msg, regressions: [msg] }, null, 2));
    } else {
      console.error(`siso-bench --ratchet: probe failed: ${msg}`);
    }
    return 1;
  }
  const result = evaluateRatchet(registry, measured);
  if (args.json) {
    console.log(JSON.stringify({
      schema: 'siso.bench-ratchet-report/1', ok: result.ok, file: args.file,
      measured: result.measured, statuses: result.statuses, regressions: result.regressions, benchmarks: result.next.benchmarks,
    }, null, 2));
  } else {
    console.log(formatRatchetTable(registry, result.measured, result.statuses));
    for (const r of result.regressions) console.error(`REGRESSION ${r}`);
    const total = Object.keys(registry.benchmarks).length;
    const measuredCount = Object.keys(result.measured).length;
    console.log(result.ok
      ? `siso-bench --ratchet: PASS (${measuredCount}/${total} measured)`
      : `siso-bench --ratchet: FAIL (${result.regressions.length} regressions)`);
  }
  if (!result.ok) return 1;
  if (args.update) {
    saveRatchetRegistry(args.file, result.next);
    if (!args.json) console.log(`siso-bench --ratchet: updated ${args.file}`);
  }
  return 0;
}

export function main(argv: readonly string[]): number {
  let args: Args;
  try { args = parseArgs(argv); }
  catch (error: unknown) {
    console.error(`siso-bench: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`${USAGE_BUDGET}\n${USAGE_RATCHET}`);
    return 2;
  }
  if (args.mode === 'ratchet') return runRatchetCli(args);
  let chosen: Budget[];
  try { chosen = select(loadBudgets(args.budgets), args.only); }
  catch (error: unknown) {
    console.error(`siso-bench: ${error instanceof Error ? error.message : String(error)}`);
    console.error(USAGE_BUDGET);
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
