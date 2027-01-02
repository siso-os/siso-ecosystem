// A process-wide daily ceiling in front of a metered provider (voice, ID checks, model calls, SMS). The business caps live in
// the features (a workspace's monthly allowance, reserved before a job exists); this is the backstop a bug cannot walk past:
// a retry loop, a stuck queue or a flood of starts is refused here, BEFORE the paid request is made.
//   admit(units, key?)  counts `units` against today's budget (UTC day) or throws BudgetExceeded (HTTP 429 with the guard's
//                       code). A `key` already admitted today is free: the same subject asked again is the provider's own
//                       idempotent session, never a second charge
//   the day             the count starts again at 00:00 UTC; the ceiling is per process (run one per host)
// A refused admission counts nothing. Units are counted when admitted, not on success: a provider that bills a failed request
// is still inside the ceiling. Units are whole numbers in the provider's own unit (characters, sessions, minor units).

export class BudgetExceeded extends Error {
  readonly status = 429;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BudgetExceeded';
    this.code = code;
  }
}

export interface DailyBudget {
  /** Admits `units` of today's spend (a `key` admitted today is free), or throws BudgetExceeded. */
  admit(units: number, key?: string): void;
  /** What today has admitted so far. */
  used(): number;
  /** What today may still admit. */
  left(): number;
}

export interface DailyBudgetOptions {
  /** Today's ceiling, in the provider's own unit. */
  readonly limit: number;
  /** Who refuses, for the message ("The voice provider"). */
  readonly what: string;
  /** The 429's error code, e.g. `voice.daily_limit`. */
  readonly code: string;
  /** Epoch ms; defaults to the wall clock. */
  readonly nowMs?: () => number;
}

export function dailyBudget(o: DailyBudgetOptions): DailyBudget {
  if (!Number.isSafeInteger(o.limit) || o.limit < 1) throw new RangeError('dailyBudget: the limit is a positive whole number');
  if (o.code.trim() === '' || o.what.trim() === '') throw new RangeError('dailyBudget: name the provider and the error code');
  const now = o.nowMs ?? Date.now;
  let day = '', used = 0, keys = new Set<string>();
  const today = (): void => {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) { day = d; used = 0; keys = new Set(); }
  };
  return {
    admit(units, key) {
      if (!Number.isSafeInteger(units) || units < 0) throw new RangeError('dailyBudget: units are a whole number from 0');
      today();
      if (key !== undefined && keys.has(key)) return;
      if (used + units > o.limit) throw new BudgetExceeded(o.code, `${o.what} has reached today's spend limit; it resets at 00:00 UTC`);
      used += units;
      // A free admission needs no memory: remembering only keys that cost bounds the set by the limit.
      if (key !== undefined && units > 0) keys.add(key);
    },
    used: () => { today(); return used; },
    left: () => { today(); return o.limit - used; },
  };
}
