// Two guards on writes an agent or a retry can repeat.
//   WriteCaps          a verb registry: every verb is declared read, write or destroy; an undeclared verb is refused
//                      (fail closed); an empty selector is refused (it means "everything" to too many APIs); each write
//                      and destroy verb draws its targets from its own refilling bucket, so one run cannot touch 200
//                      workloads in 90 seconds when the cap says 10 a minute
//   IdempotencyLedger  the ack-drop replay guard: the effect commits, the ack is lost, the client sends the same request
//                      again. The ledger keys on the Idempotency-Key, stores the request's canonical fingerprint and the
//                      response, and replays the stored response instead of running the effect twice. The same key with
//                      a different body is a mismatch, a key still running is a conflict (Stripe's rules: Brandur Leach,
//                      "Implementing Stripe-like Idempotency Keys in Postgres").
// Clock injected; no wall-clock reads in the contract.
import { invariant } from './assert.ts';
import { err, ok } from './brand.ts';
import type { Parsed } from './brand.ts';

export type VerbKind = 'read' | 'write' | 'destroy';
export interface VerbSpec {
  readonly verb: string;
  readonly kind: VerbKind;
  /** Targets the verb may touch per `perMs` window (bucket size; refills continuously). Ignored for reads. */
  readonly cap: number;
  readonly perMs: number;
}

interface Bucket { tokens: number; at: number }

export class WriteCaps {
  readonly #specs = new Map<string, VerbSpec>();
  readonly #buckets = new Map<string, Bucket>();
  readonly #now: () => number;

  constructor(specs: readonly VerbSpec[], now: () => number) {
    for (const s of specs) {
      invariant(!this.#specs.has(s.verb), `write caps: verb '${s.verb}' declared twice`);
      invariant(s.kind === 'read' || (Number.isSafeInteger(s.cap) && s.cap > 0 && Number.isSafeInteger(s.perMs) && s.perMs > 0), `write caps: '${s.verb}' needs a positive integer cap and window`);
      this.#specs.set(s.verb, s);
    }
    this.#now = now;
  }

  /** ok(targets) and the targets spent, or an error naming why the call is refused. Nothing is spent on a refusal. */
  authorize(verb: string, targets: number): Parsed<number> {
    const spec = this.#specs.get(verb);
    if (!spec) return err(`verb '${verb}' is not declared: undeclared verbs are refused`);
    if (!Number.isSafeInteger(targets) || targets < 0) return err(`verb '${verb}': target count must be a non-negative integer`);
    if (targets === 0) return err(`verb '${verb}': empty selector refused (name the targets)`);
    if (spec.kind === 'read') return ok(targets);
    const now = this.#now();
    const b = this.#buckets.get(verb) ?? { tokens: spec.cap, at: now };
    const tokens = Math.min(spec.cap, b.tokens + ((now - b.at) * spec.cap) / spec.perMs);
    if (targets > tokens) {
      this.#buckets.set(verb, { tokens, at: now });
      return err(`verb '${verb}' (${spec.kind}): ${targets} targets exceed the ${Math.floor(tokens)} left of ${spec.cap} per ${spec.perMs} ms`);
    }
    this.#buckets.set(verb, { tokens: tokens - targets, at: now });
    return ok(targets);
  }
}

/** Canonical JSON: object keys sorted at every depth, so two equal requests always have one fingerprint. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export type Idempotent<R> =
  | { readonly kind: 'applied'; readonly value: R }
  | { readonly kind: 'replayed'; readonly value: R }
  | { readonly kind: 'mismatch'; readonly error: string }
  | { readonly kind: 'conflict'; readonly error: string };

type Entry<R> = { readonly fingerprint: string; state: 'running' } | { readonly fingerprint: string; state: 'done'; value: R };

export class IdempotencyLedger<R> {
  readonly #entries = new Map<string, Entry<R>>();
  readonly #maxKeys: number;
  readonly #onEvict: ((key: string, state: 'running' | 'done') => void) | undefined;

  /** `onEvict` hears every key the ledger forgets to make room (a DST checks that only finished keys are forgotten). */
  constructor(opts: { readonly maxKeys: number; readonly onEvict?: (key: string, state: 'running' | 'done') => void }) {
    invariant(Number.isSafeInteger(opts.maxKeys) && opts.maxKeys > 0, 'idempotency ledger: maxKeys must be a positive integer');
    this.#maxKeys = opts.maxKeys;
    this.#onEvict = opts.onEvict;
  }

  get size(): number {
    return this.#entries.size;
  }

  /**
   * Runs `effect` once per key. A repeat with the same body replays the stored response; a different body is a
   * mismatch; a repeat while the first is still running is a conflict. A throwing effect is assumed not committed and
   * frees the key so the client may retry.
   */
  async run(key: string, request: unknown, effect: () => Promise<R>): Promise<Idempotent<R>> {
    invariant(key.length > 0 && key.length <= 255, 'idempotency ledger: key must be 1..255 characters');
    const fingerprint = canonicalJson(request);
    const seen = this.#entries.get(key);
    if (seen) {
      if (seen.fingerprint !== fingerprint) return { kind: 'mismatch', error: `key '${key}' was used with a different request body` };
      if (seen.state === 'running') return { kind: 'conflict', error: `key '${key}' is still being processed` };
      return { kind: 'replayed', value: seen.value };
    }
    if (!this.#makeRoom()) return { kind: 'conflict', error: `idempotency ledger full: ${this.#maxKeys} keys still running` };
    this.#entries.set(key, { fingerprint, state: 'running' });
    try {
      const value = await effect();
      this.#entries.set(key, { fingerprint, state: 'done', value });
      return { kind: 'applied', value };
    } catch (error) {
      this.#entries.delete(key);
      throw error;
    }
  }

  /** Evicts the oldest finished key when full; false when every key is still running. */
  #makeRoom(): boolean {
    if (this.#entries.size < this.#maxKeys) return true;
    for (const [k, e] of this.#entries) {
      if (e.state === 'done') {
        this.#entries.delete(k);
        this.#onEvict?.(k, e.state);
        return true;
      }
    }
    return false;
  }
}
