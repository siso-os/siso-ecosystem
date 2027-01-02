// SPDX-License-Identifier: MIT
// Zero-dep interleaved ABAB benchmark runner: alternates contenders across measured rounds after warmup
// so thermal/CPU jitter cancels out, computes exact percentiles and speedup ratios, and validates licences.
import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import {
  ARENA_RECEIPT_SCHEMA,
  computeArenaReceiptSha256,
  validateArenaReceipt,
  validateContenderLicence,
  type ArenaContender,
  type ArenaContenderResult,
  type ArenaHostInfo,
  type ArenaMetric,
  type ArenaReceipt,
  type ArenaSuite,
  type ArenaVerdict,
} from './schema.ts';

export interface RoundEvent {
  readonly phase: 'warmup' | 'measured';
  readonly round: number;
  readonly contenderIndex: number;
  readonly contenderName: string;
}

export interface RunArenaOptions {
  readonly cwd?: string;
  readonly commandTimeoutMs?: number;
  readonly nowIso?: string;
  readonly onRound?: (event: RoundEvent) => void;
}

const DEFAULT_TIE_BAND = 0.05;
const DEFAULT_CMD_TIMEOUT_MS = 30_000;

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Build an interleaved ABAB schedule of contender indices across `rounds`.
 * For 2 contenders and 3 rounds: `[0, 1, 0, 1, 0, 1]`.
 */
export function buildInterleavedSchedule(contenderCount: number, rounds: number): number[] {
  if (!Number.isSafeInteger(contenderCount) || contenderCount < 1) {
    throw new Error(`arena: contenderCount must be a positive integer (got ${String(contenderCount)})`);
  }
  if (!Number.isSafeInteger(rounds) || rounds < 0) {
    throw new Error(`arena: rounds must be a non-negative integer (got ${String(rounds)})`);
  }
  const schedule: number[] = [];
  for (let r = 0; r < rounds; r++) {
    for (let c = 0; c < contenderCount; c++) {
      schedule.push(c);
    }
  }
  return schedule;
}

/** Exact linear-interpolated percentile (R-7) over numeric samples; `p` in [0, 100]. */
export function computePercentile(values: readonly number[], p: number): number {
  if (!Number.isFinite(p) || p < 0 || p > 100) {
    throw new Error(`arena: percentile p must be in [0, 100] (got ${String(p)})`);
  }
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  if (sorted.length === 1) return sorted[0] ?? 0;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const lowVal = sorted[lo] ?? 0;
  const highVal = sorted[hi] ?? lowVal;
  return lowVal + (highVal - lowVal) * (rank - lo);
}

function collectHostInfo(): ArenaHostInfo {
  return {
    platform: process.platform,
    arch: process.arch,
    node_version: process.version.replace(/^v/, ''),
    cpu_count: Math.max(1, availableParallelism()),
  };
}

async function executeContenderOnce(
  contender: ArenaContender,
  cwd: string,
  timeoutMs: number,
): Promise<{ readonly passed: boolean; readonly elapsedMs: number; readonly rssMiB: number }> {
  const t0 = process.hrtime.bigint();
  let passed = false;
  if (contender.runner !== undefined) {
    try {
      const result = await contender.runner();
      passed = result !== false;
    } catch {
      passed = false;
    }
  } else if (contender.command !== undefined && contender.command.length > 0) {
    const [program, ...args] = contender.command;
    const bin = program === 'node' ? process.execPath : (program ?? '');
    const res = spawnSync(bin, args, {
      cwd,
      env: { ...process.env, TZ: 'UTC' },
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    });
    passed = res.status === 0 && res.error === undefined;
  }
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1_000_000;
  const rssMiB = process.memoryUsage().rss / (1024 * 1024);
  return { passed, elapsedMs: Math.max(0, elapsedMs), rssMiB };
}

function selectBest(items: readonly ArenaContenderResult[]): ArenaContenderResult | null {
  let best: ArenaContenderResult | null = null;
  for (const item of items) {
    if (best === null) {
      best = item;
      continue;
    }
    if (item.metrics.pass_rate > best.metrics.pass_rate) {
      best = item;
    } else if (
      item.metrics.pass_rate === best.metrics.pass_rate
      && item.metrics.latency_p95_ms < best.metrics.latency_p95_ms
    ) {
      best = item;
    }
  }
  return best;
}

function computeVerdict(
  results: readonly ArenaContenderResult[],
  tieBand: number,
): { readonly winner: string | null; readonly ratio: number | null; readonly verdict: ArenaVerdict } {
  const subjects = results.filter((r) => r.kind === 'subject');
  const competitors = results.filter((r) => r.kind === 'competitor');
  const bestOverall = selectBest(results);
  const subject = selectBest(subjects);
  const bestCompetitor = selectBest(competitors);

  if (subject === null || subject.metrics.pass_rate === 0) {
    return {
      winner: bestOverall && bestOverall.metrics.pass_rate > 0 ? bestOverall.name : null,
      ratio: null,
      verdict: 'invalid',
    };
  }

  if (bestCompetitor === null) {
    return {
      winner: subject.name,
      ratio: null,
      verdict: subject.metrics.pass_rate === 1 ? 'beats' : 'invalid',
    };
  }

  const subP95 = subject.metrics.latency_p95_ms;
  const compP95 = bestCompetitor.metrics.latency_p95_ms;
  const rawRatio = subP95 > 0 && compP95 > 0 ? compP95 / subP95 : (subP95 === compP95 ? 1 : null);
  const ratio = rawRatio !== null && Number.isFinite(rawRatio) && rawRatio > 0 ? round4(rawRatio) : null;

  if (subject.metrics.pass_rate < bestCompetitor.metrics.pass_rate) {
    return { winner: bestCompetitor.name, ratio, verdict: 'loses' };
  }
  if (subject.metrics.pass_rate > bestCompetitor.metrics.pass_rate) {
    return { winner: subject.name, ratio, verdict: 'beats' };
  }

  if (ratio === null) {
    return { winner: bestOverall?.name ?? null, ratio: null, verdict: 'invalid' };
  }
  if (ratio >= 1 + tieBand) {
    return { winner: subject.name, ratio, verdict: 'beats' };
  }
  if (ratio <= 1 / (1 + tieBand)) {
    return { winner: bestCompetitor.name, ratio, verdict: 'loses' };
  }
  return { winner: bestOverall?.name ?? subject.name, ratio, verdict: 'ties' };
}

function validateSuiteInput(suite: ArenaSuite): readonly string[] {
  if (suite.suite_id.trim().length === 0) throw new Error('arena: suite_id is required');
  if (!Number.isSafeInteger(suite.warmup_rounds) || suite.warmup_rounds < 0) {
    throw new Error('arena: warmup_rounds must be a non-negative integer');
  }
  if (!Number.isSafeInteger(suite.measured_rounds) || suite.measured_rounds < 1) {
    throw new Error('arena: measured_rounds must be a positive integer');
  }
  if (suite.contenders.length === 0) {
    throw new Error('arena: suite must define at least one contender');
  }
  const seen = new Set<string>();
  const normalizedLicences: string[] = [];
  for (const contender of suite.contenders) {
    if (seen.has(contender.name)) throw new Error(`arena: duplicate contender "${contender.name}"`);
    seen.add(contender.name);
    if (contender.runner === undefined && (!contender.command || contender.command.length === 0)) {
      throw new Error(`arena: contender "${contender.name}" must provide runner or command`);
    }
    const lic = validateContenderLicence(contender.licence);
    if (!lic.ok) throw new Error(`DISALLOWED_LICENCE: ${contender.name}: ${lic.error}`);
    normalizedLicences.push(lic.value);
  }
  return normalizedLicences;
}

/**
 * Execute an ArenaSuite using interleaved ABAB scheduling after warmup and return a validated,
 * SHA-256-sealed `siso.arena-receipt/1` with honest measured latencies and RSS.
 */
export async function runArenaSuite(suite: ArenaSuite, options: RunArenaOptions = {}): Promise<ArenaReceipt> {
  const normalizedLicences = validateSuiteInput(suite);
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  const tieBand = suite.tie_band_pct ?? DEFAULT_TIE_BAND;
  const nContenders = suite.contenders.length;

  const warmupOrder = buildInterleavedSchedule(nContenders, suite.warmup_rounds);
  for (let i = 0; i < warmupOrder.length; i++) {
    const idx = warmupOrder[i] ?? 0;
    const contender = suite.contenders[idx];
    if (!contender) continue;
    options.onRound?.({
      phase: 'warmup',
      round: Math.floor(i / nContenders),
      contenderIndex: idx,
      contenderName: contender.name,
    });
    await executeContenderOnce(contender, cwd, timeoutMs);
  }

  const samples: number[][] = Array.from({ length: nContenders }, () => []);
  const passedCounts: number[] = Array.from({ length: nContenders }, () => 0);
  const peakRss: number[] = Array.from({ length: nContenders }, () => 0);

  const measuredOrder = buildInterleavedSchedule(nContenders, suite.measured_rounds);
  for (let i = 0; i < measuredOrder.length; i++) {
    const idx = measuredOrder[i] ?? 0;
    const contender = suite.contenders[idx];
    if (!contender) continue;
    options.onRound?.({
      phase: 'measured',
      round: Math.floor(i / nContenders),
      contenderIndex: idx,
      contenderName: contender.name,
    });
    const run = await executeContenderOnce(contender, cwd, timeoutMs);
    samples[idx]?.push(run.elapsedMs);
    if (run.passed) passedCounts[idx] = (passedCounts[idx] ?? 0) + 1;
    if (run.rssMiB > (peakRss[idx] ?? 0)) peakRss[idx] = run.rssMiB;
  }

  const results: ArenaContenderResult[] = suite.contenders.map((contender, idx) => {
    const latencies = samples[idx] ?? [];
    const p50 = round6(computePercentile(latencies, 50));
    const p95 = Math.max(p50, round6(computePercentile(latencies, 95)));
    const p99 = Math.max(p95, round6(computePercentile(latencies, 99)));
    const metric: ArenaMetric = {
      latency_p50_ms: p50,
      latency_p95_ms: p95,
      latency_p99_ms: p99,
      pass_rate: round4((passedCounts[idx] ?? 0) / suite.measured_rounds),
      peak_rss_mib: round4(peakRss[idx] ?? 0),
      size_bytes: contender.size_bytes ?? 0,
      samples: latencies.length,
    };
    return {
      name: contender.name,
      version: contender.version,
      licence: normalizedLicences[idx] ?? contender.licence,
      kind: contender.kind,
      ...(contender.command !== undefined ? { command: contender.command } : {}),
      metrics: metric,
    };
  });

  const { winner, ratio, verdict } = computeVerdict(results, tieBand);
  const ts = options.nowIso ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const body: Omit<ArenaReceipt, 'sha256'> = {
    schema: ARENA_RECEIPT_SCHEMA,
    suite_id: suite.suite_id,
    ts,
    host_info: collectHostInfo(),
    contenders: results,
    winner,
    ratio_vs_best_competitor: ratio,
    verdict,
  };
  const candidate: ArenaReceipt = { ...body, sha256: computeArenaReceiptSha256(body) };
  const verified = validateArenaReceipt(candidate);
  if (!verified.ok) {
    throw new Error(`arena: emitted receipt failed self-validation: ${verified.error}`);
  }
  return verified.value;
}
