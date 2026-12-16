// Speed & token benchmark pillar: run the developer/agent loop's hot commands, take min/p50/p95 wall ms and stdout
// token weight, and judge them against hard budgets. `evaluateBudgets` is pure, so CI and agents get the exact ID, metric
// and delta of whatever crept from milliseconds into seconds, or bloated past its token budget.
// Zero runtime dependencies: node:* built-ins and the contract's narrowing helpers only.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isRecord, parseJson, strings } from '../contract/contract.api.ts';

export interface Budget {
  readonly id: string;
  /** Command argv, run from the repo root. `node` means this node; `{tmp}` is a fresh per-benchmark temp dir. */
  readonly argv: readonly string[];
  /** Static payload files (relative to the root): measured by read time and bytes, never executed. */
  readonly files: readonly string[];
  /** Untimed priming runs before the measured ones (a warm cache is the thing being measured). */
  readonly warmup: number;
  readonly maxP50Ms: number; readonly maxP95Ms: number; readonly maxBytes: number; readonly maxTokens: number
}

/** exitCode: the first non-zero exit across runs (127 = spawn failure); tokens = ceil(bytes / 4); wordTokens = ceil(words * 4 / 3). */
export interface BenchResult {
  readonly id: string; readonly runs: number; readonly samplesMs: readonly number[]; readonly minMs: number; readonly p50Ms: number
  readonly p95Ms: number; readonly exitCode: number; readonly bytes: number; readonly tokens: number; readonly wordTokens: number
}

export type Metric = 'ms' | 'tokens' | 'bytes' | 'exit';

export interface Regression {
  readonly id: string; readonly metric: Metric; readonly stat: 'p50' | 'p95' | 'tokens' | 'bytes' | 'exit'
  readonly measured: number; readonly budget: number; readonly delta: number
}

export interface RunOptions { readonly root: string; readonly runs?: number; readonly timeoutMs?: number; readonly nowMs?: () => number }

export class BenchUsageError extends Error {
  override readonly name = 'BenchUsageError';
}

const num = (v: unknown, key: string, id: string, fallback?: number): number => {
  const n = v ?? fallback;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new BenchUsageError(`budget ${id}: ${key} must be a number >= 0`);
  return n;
};

/** Narrow a `siso.bench-budgets/1` document. Each benchmark is a command (`argv`) or a static payload (`files`), not both. */
export function parseBudgets(value: unknown): Budget[] {
  if (!isRecord(value) || value['schema'] !== 'siso.bench-budgets/1') throw new BenchUsageError('budgets: schema must be siso.bench-budgets/1');
  const list = value['benchmarks'];
  if (!Array.isArray(list)) throw new BenchUsageError('budgets: benchmarks must be an array');
  const seen = new Set<string>();
  return list.map((b: unknown): Budget => {
    if (!isRecord(b) || typeof b['id'] !== 'string' || b['id'] === '') throw new BenchUsageError('budgets: every benchmark needs an id');
    const id = b['id'];
    if (seen.has(id)) throw new BenchUsageError(`budgets: duplicate id ${id}`);
    seen.add(id);
    const argv = strings(b['argv']);
    const files = strings(b['files']);
    if ((argv.length === 0) === (files.length === 0)) throw new BenchUsageError(`budget ${id}: exactly one of argv or files`);
    return {
      id, argv, files,
      warmup: num(b['warmup'], 'warmup', id, 0),
      maxP50Ms: num(b['maxP50Ms'], 'maxP50Ms', id),
      maxP95Ms: num(b['maxP95Ms'], 'maxP95Ms', id),
      maxBytes: num(b['maxBytes'], 'maxBytes', id),
      maxTokens: num(b['maxTokens'], 'maxTokens', id),
    };
  });
}

export function loadBudgets(path: string): Budget[] {
  return parseBudgets(parseJson(readFileSync(path, 'utf8')));
}

/** Nearest-rank percentile of an ascending list. */
export function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const i = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[i] ?? 0;
}

export const tokensOf = (bytes: number): number => Math.ceil(bytes / 4);
export const wordTokensOf = (text: string): number => Math.ceil((text.split(/\s+/).filter((w) => w !== '').length * 4) / 3);

const round = (ms: number): number => Math.round(ms * 100) / 100;

function summarize(id: string, samples: readonly number[], exitCode: number, output: string): BenchResult {
  const sorted = samples.toSorted((a, b) => a - b);
  const bytes = Buffer.byteLength(output, 'utf8');
  return {
    id, runs: samples.length, samplesMs: samples.map(round), minMs: round(sorted[0] ?? 0), p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)), exitCode, bytes, tokens: tokensOf(bytes), wordTokens: wordTokensOf(output),
  };
}

interface Shot { readonly ms: number; readonly code: number; readonly out: string }

function shoot(argv: readonly string[], root: string, timeoutMs: number, nowMs: () => number): Shot {
  const [head = '', ...rest] = argv;
  const cmd = head === 'node' ? process.execPath : head.includes('/') ? resolve(root, head) : head;
  const start = nowMs();
  const r = spawnSync(cmd, rest, { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const ms = nowMs() - start;
  const code = r.error === undefined ? (r.status ?? 128) : 127;
  return { ms, code, out: r.stdout };
}

function runOne(b: Budget, root: string, runs: number, timeoutMs: number, nowMs: () => number): BenchResult {
  if (b.files.length > 0) {
    const samples: number[] = [];
    let text = '';
    for (let i = 0; i < runs; i += 1) {
      const start = nowMs();
      text = b.files.map((f) => readFileSync(resolve(root, f), 'utf8')).join('\n');
      samples.push(nowMs() - start);
    }
    return summarize(b.id, samples, 0, text);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'siso-bench-'));
  try {
    const argv = b.argv.map((a) => a.replaceAll('{tmp}', tmp));
    for (let i = 0; i < b.warmup; i += 1) shoot(argv, root, timeoutMs, nowMs);
    const samples: number[] = [];
    let exitCode = 0;
    let out = '';
    for (let i = 0; i < runs; i += 1) {
      const s = shoot(argv, root, timeoutMs, nowMs);
      samples.push(s.ms);
      if (exitCode === 0) exitCode = s.code;
      out = s.out;
    }
    return summarize(b.id, samples, exitCode, out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Run each budgeted benchmark `runs` times (default 3), sequentially, from `root`. */
export function runBenchmarks(budgets: readonly Budget[], options: RunOptions): BenchResult[] {
  const runs = options.runs ?? 3;
  if (!Number.isSafeInteger(runs) || runs < 1) throw new BenchUsageError('runs must be an integer >= 1');
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new BenchUsageError('timeoutMs must be a positive integer');
  const nowMs = options.nowMs ?? performance.now.bind(performance);
  return budgets.map((b) => runOne(b, options.root, runs, timeoutMs, nowMs));
}

/**
 * Pure verdict: every breach, by benchmark ID, with measured vs budget and the signed delta. Millisecond budgets scale by
 * `multiplier` (loaded hosts); token, byte and exit budgets never do. A result with no budget is itself a breach.
 */
export function evaluateBudgets(results: readonly BenchResult[], budgets: readonly Budget[], multiplier = 1): Regression[] {
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new BenchUsageError('multiplier must be a number > 0');
  const byId = new Map(budgets.map((b) => [b.id, b]));
  const out: Regression[] = [];
  const check = (id: string, metric: Metric, stat: Regression['stat'], measured: number, budget: number): void => {
    if (measured > budget) out.push({ id, metric, stat, measured, budget, delta: round(measured - budget) });
  };
  for (const r of results) {
    const b = byId.get(r.id);
    if (b === undefined) {
      out.push({ id: r.id, metric: 'exit', stat: 'exit', measured: r.exitCode, budget: 0, delta: Number.NaN });
      continue;
    }
    if (r.exitCode !== 0) out.push({ id: r.id, metric: 'exit', stat: 'exit', measured: r.exitCode, budget: 0, delta: r.exitCode });
    check(r.id, 'ms', 'p50', r.p50Ms, round(b.maxP50Ms * multiplier));
    check(r.id, 'ms', 'p95', r.p95Ms, round(b.maxP95Ms * multiplier));
    check(r.id, 'tokens', 'tokens', r.tokens, b.maxTokens);
    check(r.id, 'bytes', 'bytes', r.bytes, b.maxBytes);
  }
  return out;
}

export function treeSha(root: string): string {
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env }).trim();
  } catch {
    return 'unknown';
  }
}

export interface LedgerLine {
  readonly schema: 'siso.bench-run/1'; readonly platform: string; readonly arch: string; readonly treeSha: string; readonly timestamp: string
  readonly multiplier: number; readonly results: readonly BenchResult[]; readonly regressions: readonly Regression[]
}

/** Append one compact JSONL line per run. The shell stamps the time; this stays replayable. */
export function appendLedger(path: string, line: LedgerLine): void {
  appendFileSync(path, `${JSON.stringify(line)}\n`, 'utf8');
}
