// One retry layer with a budget. Retries multiply down a call stack: five layers each trying three times hit the bottom
// 3^5 = 243 times for one user request (AWS Builders' Library, "Timeouts, retries and backoff with jitter"). Two rules
// stop that storm:
//   single layer   `retry` called inside another `retry` runs its operation once; only the outermost layer retries
//   token budget   every retry spends tokens from a shared bucket (the AWS SDK "standard" mode numbers: 500 tokens,
//                  5 per retried error, 10 per retried timeout; a success refunds what its retries spent, or 1 token
//                  when it needed none), so a dependency that is down drains the bucket and retries stop fleet-wide
// Backoff is full jitter, rng and sleep injected: the contract reads no clock and draws no randomness of its own.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invariant } from './assert.ts';
import { lowFirst, provedCore } from './bounded.ts';

export interface BudgetSpec {
  readonly capacity: number;
  readonly retryCost: number;
  readonly timeoutCost: number;
  readonly successRefund: number;
}

/** The AWS SDK "standard" retry mode quota. */
export const AWS_STANDARD_BUDGET: BudgetSpec = { capacity: 500, retryCost: 5, timeoutCost: 10, successRefund: 1 };

export type FailureKind = 'error' | 'timeout' | 'fatal';

export class RetryBudget {
  readonly #spec: BudgetSpec;
  #tokens: number;

  constructor(spec: BudgetSpec = AWS_STANDARD_BUDGET) {
    for (const [k, v] of Object.entries(spec)) invariant(Number.isSafeInteger(v) && v >= 0, `retry budget: ${k} must be a non-negative integer`);
    this.#spec = spec;
    this.#tokens = spec.capacity;
  }

  get tokens(): number {
    return this.#tokens;
  }

  /** Spends the cost of one retry; null (and nothing spent) when the bucket cannot pay for it. */
  acquire(kind: 'error' | 'timeout'): number | null {
    const cost = kind === 'timeout' ? this.#spec.timeoutCost : this.#spec.retryCost;
    if (cost > this.#tokens) return null;
    this.#tokens -= cost;
    return cost;
  }

  /** A success: refund what its retries spent, or `successRefund` when it needed none. Never above capacity. */
  succeeded(spent: number): void {
    this.#tokens = Math.min(this.#spec.capacity, this.#tokens + (spent > 0 ? spent : this.#spec.successRefund));
  }
}

export interface RetryOptions {
  readonly budget: RetryBudget;
  /** Total attempts including the first; 1 to 10. */
  readonly maxAttempts: number;
  readonly baseMs: number;
  readonly capMs: number;
  /** Uniform [0, 1). */
  readonly rng: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Which failures may be retried; anything 'fatal' propagates at once. Default: every failure is a retryable 'error'. */
  readonly classify?: (error: unknown) => FailureKind;
}

const askBackoff = provedCore(() => readFileSync(join(import.meta.dirname, '../formal/backoff-core/backoff.wasm')));
/** The most a retry waits: base, doubled once for every attempt before it, never above cap. The core counts to 2^40 - 1 ms: 34 years. */
function ceiling(attempt: number, { baseMs, capMs }: Pick<RetryOptions, 'baseMs' | 'capMs'>): number {
  for (const n of [attempt, baseMs, capMs]) invariant(Number.isSafeInteger(n) && n >= 0, 'retry: attempt, baseMs and capMs must be non-negative integers');
  const [base, cap] = [baseMs, capMs].map((ms) => lowFirst(Math.min(ms, 2 ** 40 - 1), 5));
  const said = askBackoff([...(base ?? []), ...(cap ?? []), ...lowFirst(Math.min(attempt, 65_535), 2), 0]);
  invariant(said.length === 10, 'retry: backoff-core did not take the question');
  return said.slice(0, 5).reduceRight((high, low) => high * 256 + low, 0);
}
/** Full jitter: uniform in [0, min(cap, base * 2^attempt)). */
export const fullJitter = (attempt: number, o: Pick<RetryOptions, 'baseMs' | 'capMs' | 'rng'>): number => Math.floor(o.rng() * ceiling(attempt, o));

const retrying = new AsyncLocalStorage<true>();

/** True inside a `retry` call: the place a nested retry would multiply load. */
export const insideRetry = (): boolean => retrying.getStore() === true;

/**
 * Runs `op` with at most `maxAttempts` tries, full-jitter backoff and the shared budget. Called inside another `retry`,
 * it runs `op` exactly once and lets the outer layer decide.
 */
export async function retry<T>(op: (attempt: number) => Promise<T>, o: RetryOptions): Promise<T> {
  invariant(Number.isSafeInteger(o.maxAttempts) && o.maxAttempts >= 1 && o.maxAttempts <= 10, 'retry: maxAttempts must be 1..10');
  ceiling(0, o); // options that make no wait are refused before the first attempt, not in the middle of an outage
  if (insideRetry()) return op(0);
  const classify = o.classify ?? ((): FailureKind => 'error');
  const attemptAt = async (attempt: number, spent: number): Promise<T> => {
    try {
      const value = await op(attempt);
      o.budget.succeeded(spent);
      return value;
    } catch (error) {
      const kind = classify(error);
      if (kind === 'fatal' || attempt + 1 >= o.maxAttempts) throw error;
      const cost = o.budget.acquire(kind);
      if (cost === null) throw error;
      await o.sleep(fullJitter(attempt, o));
      return attemptAt(attempt + 1, spent + cost);
    }
  };
  return retrying.run(true, () => attemptAt(0, 0));
}
