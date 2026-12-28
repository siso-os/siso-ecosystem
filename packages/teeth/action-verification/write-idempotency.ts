import { sha256 } from '../../contract/contract.api.ts';
import { canonicalJson, doOnce, type Idempotent, type Lost, type OnceStore, type Unkept } from '../../contract/reliability.api.ts';
import { proof, validId, type VerificationProof } from './solver.ts';

export interface WriteIntent {
  readonly channel: 'external' | 'outbox';
  readonly accountId: string;
  readonly operation: string;
  readonly intentId: string;
}

export interface SabotagePin {
  readonly key: string;
  readonly payloadHash: string;
  readonly status: 'PASS' | 'VOID';
  readonly mutationApplied: boolean;
  readonly triggeredCheck: string;
}

export interface WriteRequest extends WriteIntent {
  readonly mode: 'write' | 'preview_only';
  readonly idempotencyKey: string;
  /** Exact UTF-8 body to send. Canonicalize structured data before building the request. */
  readonly payload: string;
  readonly payloadHash: string;
}

export interface WriteChecks {
  readonly authorized: boolean;
  readonly rateAllowed: boolean;
  readonly pins: readonly SabotagePin[];
}

/** The key identifies one intent. Putting the body in the key would let drift start a second write. */
export function canonicalWriteKey(intent: WriteIntent): string {
  return sha256(canonicalJson([intent.channel, intent.accountId, intent.operation, intent.intentId]));
}

export function verifyWrite(request: WriteRequest, checks: WriteChecks): VerificationProof {
  if (!request || !validId(request.accountId) || !validId(request.operation) || !validId(request.intentId)
    || (request.channel !== 'external' && request.channel !== 'outbox')) return proof(['intent']);
  const failures: string[] = [];
  if (checks?.authorized !== true) failures.push('authorization');
  if (checks?.rateAllowed !== true) failures.push('rate');
  if (request.mode !== 'write' && request.mode !== 'preview_only') failures.push('mode');
  const key = canonicalWriteKey(request);
  if (request.idempotencyKey !== key) failures.push('idempotencyKey');
  const hash = typeof request.payload === 'string' ? sha256(request.payload) : null;
  if (!hash || request.payloadHash !== hash) failures.push('payloadHash');

  const matches = Array.isArray(checks?.pins) ? checks.pins.filter(pin => pin?.key === key) : [];
  const pin = matches[0];
  if (!pin) failures.push('pin.missing');
  else if (matches.length !== 1) failures.push('pin.ambiguous');
  else {
    if (pin.payloadHash !== hash) failures.push('pin.digest');
    if (pin.status !== 'PASS') failures.push('pin.void');
    if (pin.mutationApplied !== true || pin.triggeredCheck !== 'payload-drift') failures.push('pin.sabotage');
  }
  return proof(failures);
}

export type WriteOutcome = 'succeeded' | 'failed' | 'reconcile';
export type WriteSender = (bound: WriteRequest) => Promise<WriteOutcome>;
export type WriteResult = Idempotent<WriteOutcome> | Lost | Unkept<WriteOutcome>
  | { readonly kind: 'rejected'; readonly proof: VerificationProof }
  | { readonly kind: 'preview' };

/**
 * Supply fresh checks on every call and a shared, non-evicting store for the replay window.
 * Send the given key downstream. A timeout may have committed, so keep it pending reconciliation.
 */
export async function guardWrite(store: OnceStore<WriteOutcome>, request: WriteRequest, checks: WriteChecks, send: WriteSender): Promise<WriteResult> {
  const bound = Object.freeze({ ...request });
  const result = verifyWrite(bound, checks);
  if (result.verdict === 'REJECT') return { kind: 'rejected', proof: result };
  if (bound.mode === 'preview_only') return { kind: 'preview' };

  return doOnce({ store, key: bound.idempotencyKey, fingerprint: bound.payloadHash, holdMs: Infinity, waits: 0 }, async () => {
    try {
      return await send(bound);
    } catch {
      return 'reconcile';
    }
  });
}
