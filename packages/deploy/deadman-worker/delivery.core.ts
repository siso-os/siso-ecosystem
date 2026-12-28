// Pure off-box dead-man outbox delivery planner.
// Strictly pure (.core.ts): no wall clock (nowMs is passed in), no randomness, no I/O.
// Honors Retry-After (delta seconds and HTTP-date), rejects HTTP 2xx { ok: false }, drops removed recipients,
// and reports independent: false whenever off-box config is missing or shares the primary host.
import { isRecord, parseJson } from '../../contract/contract.api.ts';

export interface DeadmanConfig {
  readonly workerUrl?: string;
  readonly signingKeyPresent?: boolean;
  readonly heartbeatTimeoutSec?: number;
  readonly alertChannelConfigured?: boolean;
  readonly sameHostAsPrimary?: boolean;
}

export interface DeadmanIndependenceReport {
  readonly independent: boolean;
  readonly reasons: readonly string[];
}

export interface LastDeliveryAttempt {
  readonly httpStatus: number;
  readonly body: unknown;
  readonly retryAfterHeader?: string | null;
}

export interface OutboxItem {
  readonly id: string;
  readonly recipient: string;
  readonly payload: string;
  readonly attempts: number;
  readonly nextAttemptAtMs: number;
  readonly lastAttempt?: LastDeliveryAttempt;
}

export interface PlannerOptions {
  readonly maxAttempts?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxRetryAfterMs?: number;
}

export type DeliveryAction =
  | { readonly kind: 'send'; readonly id: string; readonly recipient: string; readonly reason: 'due' }
  | { readonly kind: 'defer'; readonly id: string; readonly recipient: string; readonly retryAtMs: number; readonly reason: 'not-due' }
  | { readonly kind: 'delivered'; readonly id: string; readonly recipient: string; readonly reason: 'provider-confirmed' }
  | {
      readonly kind: 'retry';
      readonly id: string;
      readonly recipient: string;
      readonly retryAtMs: number;
      readonly usedRetryAfter: boolean;
      readonly reason: string;
    }
  | { readonly kind: 'drop'; readonly id: string; readonly recipient: string; readonly reason: 'recipient-removed' }
  | { readonly kind: 'dead-letter'; readonly id: string; readonly recipient: string; readonly reason: string };

export interface DeliveryPlan {
  readonly independent: boolean;
  readonly independenceReasons: readonly string[];
  readonly actions: readonly DeliveryAction[];
  readonly summary: {
    readonly send: number;
    readonly defer: number;
    readonly delivered: number;
    readonly retry: number;
    readonly drop: number;
    readonly deadLetter: number;
  };
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 300_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 3_600_000;

/**
 * Evaluate whether the dead-man watcher configuration is genuinely independent of the primary service.
 * Returns `independent: false` if config is missing, incomplete, or colocated on the primary host.
 */
export function evaluateDeadmanIndependence(config: DeadmanConfig | null | undefined): DeadmanIndependenceReport {
  if (config === null || config === undefined) {
    return { independent: false, reasons: ['dead-man config missing'] };
  }
  const reasons: string[] = [];
  if (typeof config.workerUrl !== 'string' || config.workerUrl.trim().length === 0) {
    reasons.push('workerUrl missing');
  }
  if (config.signingKeyPresent !== true) {
    reasons.push('signingKey missing');
  }
  if (typeof config.heartbeatTimeoutSec !== 'number' || !Number.isFinite(config.heartbeatTimeoutSec) || config.heartbeatTimeoutSec <= 0) {
    reasons.push('heartbeatTimeoutSec missing or invalid');
  }
  if (config.alertChannelConfigured !== true) {
    reasons.push('alertChannel not configured');
  }
  if (config.sameHostAsPrimary !== false) {
    reasons.push('worker must run off-box (sameHostAsPrimary must be explicitly false)');
  }
  return { independent: reasons.length === 0, reasons };
}

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) relative to `nowMs`.
 * Returns `null` when absent, negative, or malformed; clamps valid values to `[0, maxRetryAfterMs]`.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
  maxRetryAfterMs: number = DEFAULT_MAX_RETRY_AFTER_MS,
): number | null {
  if (typeof headerValue !== 'string' || !Number.isFinite(nowMs) || !Number.isFinite(maxRetryAfterMs) || maxRetryAfterMs < 0) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(maxRetryAfterMs, seconds * 1_000);
  }
  if (/^[+-]\d+$/.test(trimmed)) return null;
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  const delta = parsedDateMs - nowMs;
  if (delta < 0) return 0;
  return Math.min(maxRetryAfterMs, delta);
}

/**
 * Check whether an HTTP delivery response truly succeeded.
 * Rejects non-2xx statuses, JSON objects carrying `{ ok: false }`, and truncated/malformed JSON objects.
 */
export function isProviderBodyOk(httpStatus: number, body: unknown): { readonly ok: boolean; readonly reason: string } {
  if (!Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus >= 300) {
    return { ok: false, reason: `http-${String(httpStatus)}` };
  }
  if (isRecord(body)) {
    if (Object.hasOwn(body, 'ok') && body['ok'] === false) {
      return { ok: false, reason: 'provider-body-ok-false' };
    }
    return { ok: true, reason: 'provider-confirmed' };
  }
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed.startsWith('{')) {
      let parsed: unknown;
      try {
        parsed = parseJson(trimmed);
      } catch {
        return { ok: false, reason: 'malformed-json-body' };
      }
      if (isRecord(parsed) && Object.hasOwn(parsed, 'ok') && parsed['ok'] === false) {
        return { ok: false, reason: 'provider-body-ok-false' };
      }
    }
    return { ok: true, reason: 'provider-confirmed' };
  }
  return { ok: true, reason: 'provider-confirmed' };
}

/** Pure outbox delivery planner for an off-box dead-man watcher. */
export function planOutboxDeliveries(
  items: readonly OutboxItem[],
  activeRecipients: readonly string[],
  config: DeadmanConfig | null | undefined,
  nowMs: number,
  options: PlannerOptions = {},
): DeliveryPlan {
  const independence = evaluateDeadmanIndependence(config);
  const activeSet = new Set(activeRecipients);
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;

  const actions: DeliveryAction[] = [];
  let send = 0;
  let defer = 0;
  let delivered = 0;
  let retry = 0;
  let drop = 0;
  let deadLetter = 0;

  for (const item of items) {
    if (!activeSet.has(item.recipient)) {
      actions.push({ kind: 'drop', id: item.id, recipient: item.recipient, reason: 'recipient-removed' });
      drop++;
      continue;
    }

    if (item.lastAttempt !== undefined) {
      const check = isProviderBodyOk(item.lastAttempt.httpStatus, item.lastAttempt.body);
      if (check.ok) {
        actions.push({ kind: 'delivered', id: item.id, recipient: item.recipient, reason: 'provider-confirmed' });
        delivered++;
        continue;
      }
      if (item.attempts >= maxAttempts) {
        actions.push({ kind: 'dead-letter', id: item.id, recipient: item.recipient, reason: check.reason });
        deadLetter++;
        continue;
      }
      const retryAfterMs = parseRetryAfterMs(item.lastAttempt.retryAfterHeader, nowMs, maxRetryAfterMs);
      const backoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.max(0, item.attempts - 1));
      const delayMs = retryAfterMs ?? backoffMs;
      actions.push({
        kind: 'retry',
        id: item.id,
        recipient: item.recipient,
        retryAtMs: nowMs + delayMs,
        usedRetryAfter: retryAfterMs !== null,
        reason: check.reason,
      });
      retry++;
      continue;
    }

    if (item.nextAttemptAtMs <= nowMs) {
      actions.push({ kind: 'send', id: item.id, recipient: item.recipient, reason: 'due' });
      send++;
    } else {
      actions.push({ kind: 'defer', id: item.id, recipient: item.recipient, retryAtMs: item.nextAttemptAtMs, reason: 'not-due' });
      defer++;
    }
  }

  return {
    independent: independence.independent,
    independenceReasons: independence.reasons,
    actions,
    summary: { send, defer, delivered, retry, drop, deadLetter },
  };
}
