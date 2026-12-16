// Pure fleet runaway-loop & Wi-Fi anomaly watchdog engine.
// Evaluates per-process/service telemetry through breaker physics and emits deterministic verdicts.
import { isBotBlockFingerprint } from './breaker.core.ts';
import type { CongestionSource } from './types.core.ts';

export type WatchdogSeverity = 'ok' | 'warn' | 'critical';
export type WatchdogAction = 'none' | 'defer_bulk' | 'throttle_process' | 'trip_breaker';

export interface ProcessTelemetry {
  readonly name: string;
  readonly pid: number;
  readonly host: string;
  readonly sustainedMbps: number;
  readonly failuresLastHour: number;
  readonly sampleError?: string;
}

export interface WatchdogFinding {
  readonly severity: WatchdogSeverity;
  readonly action: WatchdogAction;
  readonly target: string;
  readonly host: string;
  readonly reason: string;
}

export interface WatchdogReport {
  readonly status: WatchdogSeverity;
  readonly congestion: CongestionSource;
  readonly yieldToHouse: boolean;
  readonly findings: readonly WatchdogFinding[];
}

export interface WatchdogThresholds {
  readonly maxSustainedBulkMbps: number;
  readonly maxFailuresPerHour: number;
  readonly airCongestionThrottleMbps: number;
}

export const DEFAULT_WATCHDOG_THRESHOLDS: WatchdogThresholds = {
  maxSustainedBulkMbps: 8,
  maxFailuresPerHour: 20,
  airCongestionThrottleMbps: 2,
};

export function evaluateFleetHealth(
  processes: readonly ProcessTelemetry[],
  congestion: CongestionSource,
  yieldToHouse: boolean,
  thresholds: WatchdogThresholds = DEFAULT_WATCHDOG_THRESHOLDS,
): WatchdogReport {
  const findings: WatchdogFinding[] = [];

  for (const p of processes) {
    if (p.sampleError !== undefined && isBotBlockFingerprint(p.sampleError)) {
      findings.push({
        severity: 'critical',
        action: 'trip_breaker',
        target: `${p.name} (pid ${String(p.pid)})`,
        host: p.host,
        reason: `bot-block/429 error loop detected: ${p.sampleError.slice(0, 96)}`,
      });
      continue;
    }

    if (p.failuresLastHour >= thresholds.maxFailuresPerHour) {
      findings.push({
        severity: 'critical',
        action: 'trip_breaker',
        target: `${p.name} (pid ${String(p.pid)})`,
        host: p.host,
        reason: `${String(p.failuresLastHour)} failures/hour exceeds threshold (${String(thresholds.maxFailuresPerHour)})`,
      });
      continue;
    }

    if ((congestion === 'air' || congestion === 'both' || yieldToHouse) && p.sustainedMbps >= thresholds.airCongestionThrottleMbps) {
      findings.push({
        severity: 'warn',
        action: 'defer_bulk',
        target: `${p.name} (pid ${String(p.pid)})`,
        host: p.host,
        reason: `${p.sustainedMbps.toFixed(1)} Mbit/s during ${yieldToHouse ? 'house-active yield' : `${congestion} congestion`}`,
      });
      continue;
    }

    if (p.sustainedMbps >= thresholds.maxSustainedBulkMbps) {
      findings.push({
        severity: 'warn',
        action: 'throttle_process',
        target: `${p.name} (pid ${String(p.pid)})`,
        host: p.host,
        reason: `sustained ${p.sustainedMbps.toFixed(1)} Mbit/s exceeds bulk ceiling (${String(thresholds.maxSustainedBulkMbps)} Mbit/s)`,
      });
    }
  }

  let status: WatchdogSeverity = 'ok';
  for (const f of findings) {
    if (f.severity === 'critical') {
      status = 'critical';
      break;
    }
    if (f.severity === 'warn') status = 'warn';
  }

  return { status, congestion, yieldToHouse, findings };
}
