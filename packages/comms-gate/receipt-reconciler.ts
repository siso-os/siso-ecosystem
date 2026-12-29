// Deterministic multi-channel delivery-receipt & dead-letter reconciler (email, whatsapp, zalo, sms, webhook).
// Fails closed on unacknowledged sends past SLA, silent drops, unreconciled failures, retry storms, and channel SPOF.
import { finding } from './finding.ts';
import type { Finding } from './finding.ts';

export type CommsChannel = 'email' | 'whatsapp' | 'zalo' | 'sms' | 'webhook';
export type SendCriticality = 'critical' | 'transactional' | 'bulk';
export type SendStatus = 'queued' | 'sent' | 'delivered' | 'bounced' | 'failed' | 'dead_letter';

export interface SendRecord {
  readonly id: string;
  readonly channel: CommsChannel;
  readonly criticality: SendCriticality;
  readonly sentAtMs: number;
  readonly status: SendStatus;
  readonly providerMessageId?: string;
  readonly ackedAtMs?: number;
  readonly attemptCount: number;
  readonly deadLettered?: boolean;
  readonly recipientKey?: string;
}

export interface ChannelHealth {
  readonly channel: CommsChannel;
  readonly healthy: boolean;
  readonly supportsCritical?: boolean;
}

export interface ReconcilePolicy {
  readonly nowMs: number;
  readonly ackSlaMs: Readonly<Partial<Record<SendCriticality, number>>>;
  readonly maxAttemptsPerMessage: number;
  readonly retryStormWindowMs: number;
  readonly retryStormThreshold: number;
  readonly minHealthyCriticalChannels: number;
}

export const COMMS_CHANNELS: readonly CommsChannel[] = ['email', 'whatsapp', 'zalo', 'sms', 'webhook'];

export const DEFAULT_ACK_SLA_MS: Readonly<Record<SendCriticality, number>> = {
  critical: 60_000,
  transactional: 300_000,
  bulk: 3_600_000,
};

export function createReconcilePolicy(nowMs: number, overrides?: Partial<ReconcilePolicy>): ReconcilePolicy {
  return {
    nowMs,
    ackSlaMs: { ...DEFAULT_ACK_SLA_MS, ...overrides?.ackSlaMs },
    maxAttemptsPerMessage: overrides?.maxAttemptsPerMessage ?? 5,
    retryStormWindowMs: overrides?.retryStormWindowMs ?? 60_000,
    retryStormThreshold: overrides?.retryStormThreshold ?? 20,
    minHealthyCriticalChannels: overrides?.minHealthyCriticalChannels ?? 2,
  };
}

function checkChannelSpof(
  sends: readonly SendRecord[],
  channels: readonly ChannelHealth[],
  policy: ReconcilePolicy,
): Finding[] {
  const out: Finding[] = [];
  const hasCriticalSends = sends.some((s) => s.criticality === 'critical');
  const healthyCritical = new Set<CommsChannel>();
  const healthByChannel = new Map<CommsChannel, boolean>();

  for (const ch of channels) {
    healthByChannel.set(ch.channel, ch.healthy);
    if (ch.healthy && ch.supportsCritical !== false) {
      healthyCritical.add(ch.channel);
    }
  }

  if ((hasCriticalSends || channels.length > 0) && healthyCritical.size < policy.minHealthyCriticalChannels) {
    out.push(
      finding(
        'comms/receipt-channel-spof',
        'channels',
        `Only ${healthyCritical.size} healthy critical alert channel(s) available (minimum ${policy.minHealthyCriticalChannels} to avoid SPOF).`,
        'Configure and verify at least two independent healthy channels (e.g. email + sms/whatsapp/webhook) for critical alerts.',
      ),
    );
  }

  for (const send of sends) {
    if (send.criticality === 'critical' && healthByChannel.get(send.channel) === false) {
      out.push(
        finding(
          'comms/receipt-unhealthy-channel',
          `sends.${send.id}`,
          `Critical message "${send.id}" was routed to unhealthy channel "${send.channel}".`,
          'Fail over critical sends to a healthy secondary channel.',
        ),
      );
    }
  }
  return out;
}

function checkRetryStorms(sends: readonly SendRecord[], policy: ReconcilePolicy): Finding[] {
  const out: Finding[] = [];
  const byChannel = new Map<CommsChannel, SendRecord[]>();
  for (const s of sends) {
    if (s.attemptCount <= 1) continue;
    const list = byChannel.get(s.channel) ?? [];
    list.push(s);
    byChannel.set(s.channel, list);
  }

  for (const [channel, records] of byChannel.entries()) {
    const sorted = records.toSorted((a, b) => a.sentAtMs - b.sentAtMs);
    let left = 0;
    let windowRetries = 0;
    let maxRetries = 0;
    for (let right = 0; right < sorted.length; right++) {
      const curr = sorted[right];
      if (!curr) continue;
      windowRetries += curr.attemptCount - 1;
      while (left <= right) {
        const earliest = sorted[left];
        if (!earliest || curr.sentAtMs - earliest.sentAtMs <= policy.retryStormWindowMs) break;
        windowRetries -= earliest.attemptCount - 1;
        left += 1;
      }
      if (windowRetries > maxRetries) maxRetries = windowRetries;
    }
    if (maxRetries >= policy.retryStormThreshold) {
      out.push(
        finding(
          'comms/receipt-retry-storm',
          `channels.${channel}`,
          `Retry storm on "${channel}": ${maxRetries} retries within ${policy.retryStormWindowMs}ms (limit ${policy.retryStormThreshold}).`,
          'Apply exponential backoff, circuit-break the failing provider, and route failed messages to a dead-letter queue.',
        ),
      );
    }
  }
  return out;
}

export function reconcileReceipts(
  sends: readonly SendRecord[],
  channels: readonly ChannelHealth[],
  policy: ReconcilePolicy,
): Finding[] {
  const out: Finding[] = [];
  const seenIds = new Set<string>();

  for (const send of sends) {
    const at = `sends.${send.id}`;
    if (seenIds.has(send.id)) {
      out.push(
        finding(
          'comms/receipt-duplicate-id',
          at,
          `Duplicate send record id "${send.id}" detected.`,
          'Ensure idempotency keys uniquely identify each outbound send.',
        ),
      );
    }
    seenIds.add(send.id);

    if (send.attemptCount < 1 || !Number.isInteger(send.attemptCount)) {
      out.push(
        finding(
          'comms/receipt-invalid-attempts',
          at,
          `Send "${send.id}" has invalid attemptCount=${send.attemptCount}.`,
          'Record a positive integer attemptCount for every send.',
        ),
      );
    } else if (send.attemptCount > policy.maxAttemptsPerMessage) {
      out.push(
        finding(
          'comms/receipt-retry-limit',
          at,
          `Send "${send.id}" on ${send.channel} retried ${send.attemptCount} times (max ${policy.maxAttemptsPerMessage}).`,
          'Cap retries and move exhausted messages to the dead-letter queue.',
        ),
      );
    }

    const providerId = send.providerMessageId?.trim() ?? '';
    if ((send.status === 'sent' || send.status === 'delivered') && providerId.length === 0) {
      out.push(
        finding(
          'comms/receipt-silent-drop',
          at,
          `Send "${send.id}" on ${send.channel} is marked "${send.status}" with no providerMessageId (silent drop risk).`,
          'Fail closed unless the provider returns a durable message id and receipt.',
        ),
      );
    }

    if (send.status === 'delivered') {
      if (send.ackedAtMs === undefined || send.ackedAtMs < send.sentAtMs) {
        out.push(
          finding(
            'comms/receipt-missing-ack',
            at,
            `Send "${send.id}" on ${send.channel} is marked "delivered" without a valid ackedAtMs >= sentAtMs.`,
            'Record the provider delivery-receipt timestamp when transitioning to delivered.',
          ),
        );
      }
    }

    if (send.status === 'sent' || send.status === 'queued') {
      const slaMs = policy.ackSlaMs[send.criticality] ?? DEFAULT_ACK_SLA_MS[send.criticality];
      const elapsedMs = policy.nowMs - send.sentAtMs;
      if (elapsedMs > slaMs) {
        out.push(
          finding(
            'comms/receipt-sla-breach',
            at,
            `Unacknowledged ${send.criticality} send "${send.id}" on ${send.channel} exceeded SLA (${elapsedMs}ms > ${slaMs}ms).`,
            'Reconcile provider webhook status, escalate alert, or dead-letter the stuck send.',
          ),
        );
      }
    }

    if ((send.status === 'failed' || send.status === 'bounced') && send.criticality !== 'bulk' && send.deadLettered !== true) {
      out.push(
        finding(
          'comms/receipt-no-dlq',
          at,
          `${send.criticality} send "${send.id}" on ${send.channel} ended as "${send.status}" without dead-letter capture.`,
          'Write failed/bounced transactional and critical messages to a dead-letter queue for replay or operator action.',
        ),
      );
    }
  }

  out.push(...checkRetryStorms(sends, policy));
  out.push(...checkChannelSpof(sends, channels, policy));
  return out;
}
