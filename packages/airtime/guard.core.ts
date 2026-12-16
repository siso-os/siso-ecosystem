// Universal deterministic execution guard for cron jobs, systemd timers, and LaunchAgents.
// Pure decision & state machine: classifies permanent errors (EPERM/ENOENT/ENOSPC/404/429/bot-block),
// enforces disk-floor, GitHub quota reserve, and Wi-Fi airtime yield before spawning child work.
import { isBotBlockFingerprint } from './breaker.core.ts';
import type { CongestionSource } from './types.core.ts';

export type GuardErrorClass =
  | 'none'
  | 'eperm'
  | 'enoent'
  | 'disk_full'
  | 'http_404'
  | 'rate_limit_or_bot'
  | 'transient';

export type GuardDecisionKind =
  | 'run'
  | 'skip_backoff'
  | 'skip_disk_floor'
  | 'skip_gh_quota'
  | 'skip_air_congestion';

export interface GuardState {
  readonly name: string;
  readonly runs: number;
  readonly skipped: number;
  readonly consecutiveFailures: number;
  readonly lastExitCode: number;
  readonly lastErrorClass: GuardErrorClass;
  readonly lastErrorSummary: string | null;
  readonly backoffUntilEpochSec: number;
  readonly lastRunEpochSec: number;
  readonly lastDurationMs: number;
}

export interface GuardPreflightInput {
  readonly nowEpochSec: number;
  readonly minDiskGib?: number;
  readonly freeDiskGib?: number | null;
  readonly minGhQuota?: number;
  readonly ghRemaining?: number | null;
  readonly yieldOnAir?: boolean;
  readonly congestion?: CongestionSource;
  readonly yieldToHouse?: boolean;
}

export interface GuardPreflightDecision {
  readonly kind: GuardDecisionKind;
  readonly allowed: boolean;
  readonly retryAfterSec: number;
  readonly reason: string;
}

export function createGuardState(name: string): GuardState {
  return {
    name,
    runs: 0,
    skipped: 0,
    consecutiveFailures: 0,
    lastExitCode: 0,
    lastErrorClass: 'none',
    lastErrorSummary: null,
    backoffUntilEpochSec: 0,
    lastRunEpochSec: 0,
    lastDurationMs: 0,
  };
}

export function classifyGuardError(exitCode: number, output: string): GuardErrorClass {
  if (exitCode === 0) return 'none';
  if (exitCode === 127 || /No such file or directory|command not found|\bENOENT\b/i.test(output)) {
    return 'enoent';
  }
  if (/\bEPERM\b|Operation not permitted|Permission denied/i.test(output)) {
    return 'eperm';
  }
  if (/\bENOSPC\b|No space left on device|disk-full|insufficient free space/i.test(output)) {
    return 'disk_full';
  }
  if (isBotBlockFingerprint(output)) {
    return 'rate_limit_or_bot';
  }
  if (/unexpected status code:\s*404|\bHTTP[/\d.\s]+404\b|\b404 Not Found\b/i.test(output)) {
    return 'http_404';
  }
  return 'transient';
}

export function evaluateGuardPreflight(
  state: GuardState,
  input: GuardPreflightInput,
): GuardPreflightDecision {
  if (state.backoffUntilEpochSec > input.nowEpochSec) {
    const wait = Math.ceil(state.backoffUntilEpochSec - input.nowEpochSec);
    return {
      kind: 'skip_backoff',
      allowed: false,
      retryAfterSec: wait,
      reason: `breaker backoff (${state.lastErrorClass}, ${String(state.consecutiveFailures)} fails, ${String(wait)}s left)`,
    };
  }

  if (
    input.minDiskGib !== undefined &&
    input.minDiskGib > 0 &&
    input.freeDiskGib !== undefined &&
    input.freeDiskGib !== null &&
    input.freeDiskGib < input.minDiskGib
  ) {
    return {
      kind: 'skip_disk_floor',
      allowed: false,
      retryAfterSec: 300,
      reason: `disk ${input.freeDiskGib.toFixed(1)} GiB < floor ${input.minDiskGib.toFixed(1)} GiB`,
    };
  }

  if (
    input.minGhQuota !== undefined &&
    input.minGhQuota > 0 &&
    input.ghRemaining !== undefined &&
    input.ghRemaining !== null &&
    input.ghRemaining < input.minGhQuota
  ) {
    return {
      kind: 'skip_gh_quota',
      allowed: false,
      retryAfterSec: 300,
      reason: `GitHub quota ${String(input.ghRemaining)} < reserve ${String(input.minGhQuota)}`,
    };
  }

  if (
    input.yieldOnAir === true &&
    (input.yieldToHouse === true || input.congestion === 'air' || input.congestion === 'both')
  ) {
    return {
      kind: 'skip_air_congestion',
      allowed: false,
      retryAfterSec: 60,
      reason: input.yieldToHouse === true ? 'yielding to house-active Wi-Fi (Dad Mode)' : `yielding to ${input.congestion} congestion`,
    };
  }

  return { kind: 'run', allowed: true, retryAfterSec: 0, reason: 'admitted' };
}

export function recordGuardSkip(state: GuardState): GuardState {
  return { ...state, skipped: state.skipped + 1 };
}

export function recordGuardResult(
  state: GuardState,
  exitCode: number,
  stderrSample: string,
  durationMs: number,
  nowEpochSec: number,
): GuardState {
  if (exitCode === 0) {
    return {
      ...state,
      runs: state.runs + 1,
      consecutiveFailures: 0,
      lastExitCode: 0,
      lastErrorClass: 'none',
      lastErrorSummary: null,
      backoffUntilEpochSec: 0,
      lastRunEpochSec: nowEpochSec,
      lastDurationMs: Math.max(0, Math.round(durationMs)),
    };
  }

  const errorClass = classifyGuardError(exitCode, stderrSample);
  const consecutiveFailures = state.consecutiveFailures + 1;
  const isPermanent = errorClass !== 'transient';
  // Permanent failures (EPERM/ENOENT/ENOSPC/404/429) back off immediately: 60s -> 180s -> 600s -> 1800s -> 3600s.
  // Transient errors allow 2 quick retries before backing off.
  let backoffSec = 0;
  if (isPermanent) {
    const ladder = [60, 180, 600, 1_800, 3_600] as const;
    backoffSec = ladder[Math.min(consecutiveFailures - 1, ladder.length - 1)] ?? 3_600;
  } else if (consecutiveFailures >= 3) {
    backoffSec = Math.min(1_800, 60 * Math.pow(2, Math.min(consecutiveFailures - 3, 5)));
  }

  const summary = stderrSample.trim().split('\n').at(-1)?.slice(0, 140) ?? `exit ${String(exitCode)}`;
  return {
    ...state,
    runs: state.runs + 1,
    consecutiveFailures,
    lastExitCode: exitCode,
    lastErrorClass: errorClass,
    lastErrorSummary: summary,
    backoffUntilEpochSec: backoffSec > 0 ? nowEpochSec + backoffSec : 0,
    lastRunEpochSec: nowEpochSec,
    lastDurationMs: Math.max(0, Math.round(durationMs)),
  };
}
