// Waveform bufferbloat grading, Apple RPM responsiveness scoring, and netlog incident blame engine.
// Pure: operates on arrays of latencies and parsed netlog rows.
import type { BlameVerdict, BufferbloatGrade, CongestionSource, RttMs } from './types.core.ts';
import { rttMs } from './types.core.ts';

export interface LatencySummary {
  readonly count: number;
  readonly minMs: RttMs;
  readonly p50Ms: RttMs;
  readonly p90Ms: RttMs;
  readonly p95Ms: RttMs;
  readonly p99Ms: RttMs;
  readonly maxMs: RttMs;
}

export interface BufferbloatReport {
  readonly idleMs: RttMs;
  readonly loadedMs: RttMs;
  readonly deltaMs: RttMs;
  readonly grade: BufferbloatGrade;
  readonly rpm: number;
}

export interface NetlogSample {
  readonly utc: string;
  readonly gwLoss: number;
  readonly gwP50Ms: RttMs;
  readonly gwMaxMs: RttMs;
  readonly netLoss: number;
  readonly netP50Ms: RttMs;
  readonly netMaxMs: RttMs;
  readonly dnMbps: number;
  readonly upMbps: number;
  readonly topProcess: string | null;
}

export interface IncidentJudgment {
  readonly verdict: BlameVerdict;
  readonly congestion: CongestionSource;
  readonly reason: string;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, p));
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(clamped * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

export function summarizeLatencies(samples: readonly number[]): LatencySummary {
  const clean = samples.filter((v) => Number.isFinite(v) && v >= 0).toSorted((a, b) => a - b);
  if (clean.length === 0) {
    const z = rttMs(0);
    return { count: 0, minMs: z, p50Ms: z, p90Ms: z, p95Ms: z, p99Ms: z, maxMs: z };
  }
  return {
    count: clean.length,
    minMs: rttMs(clean[0] ?? 0),
    p50Ms: rttMs(percentile(clean, 0.5)),
    p90Ms: rttMs(percentile(clean, 0.9)),
    p95Ms: rttMs(percentile(clean, 0.95)),
    p99Ms: rttMs(percentile(clean, 0.99)),
    maxMs: rttMs(clean[clean.length - 1] ?? 0),
  };
}

/** Waveform bufferbloat grading thresholds based on loaded minus unloaded latency delta. */
export function gradeBufferbloat(idleMs: RttMs, loadedMs: RttMs): BufferbloatReport {
  const delta = Math.max(0, loadedMs - idleMs);
  let grade: BufferbloatGrade = 'F';
  if (delta < 5) grade = 'A+';
  else if (delta < 30) grade = 'A';
  else if (delta < 60) grade = 'B';
  else if (delta < 200) grade = 'C';
  else if (delta < 400) grade = 'D';
  const workingMs = Math.max(1, loadedMs);
  const rpm = Math.round(60_000 / workingMs);
  return {
    idleMs,
    loadedMs,
    deltaMs: rttMs(Number(delta.toFixed(1))),
    grade,
    rpm,
  };
}

export function judgeIncident(laptop: NetlogSample, mini: NetlogSample | null): IncidentJudgment {
  if (laptop.gwLoss >= 25 && laptop.netLoss >= 25) {
    return {
      verdict: 'HUB_DOWN',
      congestion: 'both',
      reason: 'gateway and internet both unreachable',
    };
  }
  const airBad = laptop.gwMaxMs >= 100 || laptop.gwLoss >= 2;
  const lineOnlyDelta = Math.max(0, laptop.netMaxMs - laptop.gwMaxMs);
  const lineBad = lineOnlyDelta >= 120 || (laptop.netLoss >= 3 && laptop.gwLoss === 0);
  const congestion: CongestionSource = airBad && lineBad ? 'both' : airBad ? 'air' : lineBad ? 'line' : 'idle';

  const miniBusy = mini !== null && (mini.dnMbps >= 2.5 || mini.upMbps >= 1.2);
  const laptopBusy = laptop.dnMbps >= 25 || laptop.upMbps >= 8;

  if (miniBusy && !laptopBusy) {
    return {
      verdict: 'OURS',
      congestion,
      reason: `Mini moving ${mini.dnMbps.toFixed(1)}/${mini.upMbps.toFixed(1)} Mbit/s (${mini.topProcess ?? 'unknown'})`,
    };
  }
  if (laptopBusy && !miniBusy) {
    return {
      verdict: 'LAPTOP',
      congestion,
      reason: `Laptop moving ${laptop.dnMbps.toFixed(1)}/${laptop.upMbps.toFixed(1)} Mbit/s`,
    };
  }
  if (miniBusy && laptopBusy) {
    return {
      verdict: 'OURS',
      congestion,
      reason: `Both laptop (${laptop.dnMbps.toFixed(1)}/${laptop.upMbps.toFixed(1)}) and Mini (${mini.dnMbps.toFixed(1)}/${mini.upMbps.toFixed(1)}) active`,
    };
  }
  return {
    verdict: 'NOT_OURS',
    congestion,
    reason: 'both fleet hosts quiet during spike',
  };
}

const NETLOG_LINE_RX =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s+gw\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+net\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+.*\bdn\s+([\d.]+)\s+up\s+([\d.]+)/;

export function parseNetlogLine(line: string): NetlogSample | null {
  const m = NETLOG_LINE_RX.exec(line.trim());
  if (m === null) return null;
  const topMatch = /\btop\s+([^,\s]+)/.exec(line);
  return {
    utc: m[1] ?? '',
    gwLoss: Number(m[2] ?? 0),
    gwP50Ms: rttMs(Number(m[3] ?? 0)),
    gwMaxMs: rttMs(Number(m[4] ?? 0)),
    netLoss: Number(m[5] ?? 0),
    netP50Ms: rttMs(Number(m[6] ?? 0)),
    netMaxMs: rttMs(Number(m[7] ?? 0)),
    dnMbps: Number(m[8] ?? 0),
    upMbps: Number(m[9] ?? 0),
    topProcess: topMatch !== null && topMatch[1] !== 'none' ? (topMatch[1] ?? null) : null,
  };
}
