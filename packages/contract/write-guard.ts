// Two guards on writes an agent or a retry can repeat.
//   WriteCaps          a verb registry: every verb is declared read, write or destroy; an undeclared verb is refused
//                      (fail closed); an empty selector is refused (it means "everything" to too many APIs); each write
//                      and destroy verb draws its targets from its own refilling bucket, so one run cannot touch 200
//                      workloads in 90 seconds when the cap says 10 a minute
//   IdempotencyLedger  the in-memory store of doOnce (do-once.ts, where the rules are): the effect commits, the ack is lost, the client
//                      sends the same request again and gets the stored response (Stripe's rules: Brandur Leach, "Implementing
//                      Stripe-like Idempotency Keys in Postgres")
// Clock injected; no wall-clock reads in the contract.
import { invariant } from './assert.ts';
import { err, ok } from './brand.ts';
import type { Parsed } from './brand.ts';
import { doOnce } from './do-once.ts';
import type { Idempotent, OnceStore, Taken } from './do-once.ts';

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

type Entry<R> = { readonly fingerprint: string; readonly claim: string }
  & ({ readonly state: 'running'; readonly until: number } | { readonly state: 'done'; readonly value: R });

/** The in-memory store for `doOnce`, and `run`, which is doOnce on it without the wait. It dies with its process, so a crash or a
 *  second process is not guarded: keep answers in a database there (packages/db/once-store.ts). */
export class IdempotencyLedger<R> implements OnceStore<R> {
  readonly #entries = new Map<string, Entry<R>>();
  readonly #maxKeys: number;
  readonly #onEvict: ((key: string, state: 'running' | 'done') => void) | undefined;
  readonly #now: () => number;
  #claims = 0;

  /** `onEvict` hears every key the ledger forgets to make room (a DST checks that only finished keys are forgotten).
   *  Without `now` a claim never runs out. */
  constructor(opts: { readonly maxKeys: number; readonly onEvict?: (key: string, state: 'running' | 'done') => void; readonly now?: () => number }) {
    invariant(Number.isSafeInteger(opts.maxKeys) && opts.maxKeys > 0, 'idempotency ledger: maxKeys must be a positive integer');
    this.#maxKeys = opts.maxKeys;
    this.#onEvict = opts.onEvict;
    this.#now = opts.now ?? (() => 0);
  }

  get size(): number {
    return this.#entries.size;
  }

  /**
   * Runs `effect` once per key. A repeat with the same body replays the stored response; a different body is a
   * mismatch; a repeat while the first is still running is a conflict. A throwing effect is assumed not committed and
   * frees the key so the client may retry. Never 'lost': this claim does not run out.
   */
  run(key: string, request: unknown, effect: () => Promise<R>): Promise<Idempotent<R>> {
    return doOnce({ store: this, key, fingerprint: canonicalJson(request), holdMs: Infinity, waits: 0 }, effect) as Promise<Idempotent<R>>;
  }

  async take(key: string, fingerprint: string, holdMs: number): Promise<Taken<R>> {
    const seen = this.#entries.get(key);
    if (seen) {
      if (seen.fingerprint !== fingerprint) return { kind: 'mismatch' };
      if (seen.state === 'done') return { kind: 'kept', value: seen.value };
      if (this.#now() < seen.until) return { kind: 'running' };
    } else if (!this.#makeRoom()) return { kind: 'running', why: `idempotency ledger full: ${this.#maxKeys} keys still running` };
    const claim = String(++this.#claims);
    this.#entries.set(key, { fingerprint, claim, state: 'running', until: this.#now() + holdMs });
    return { kind: 'mine', claim };
  }

  async keep(key: string, claim: string, value: R): Promise<boolean> {
    const held = this.#held(key, claim);
    if (held) this.#entries.set(key, { fingerprint: held.fingerprint, claim, state: 'done', value });
    return held !== undefined;
  }

  async drop(key: string, claim: string): Promise<void> {
    if (this.#held(key, claim)) this.#entries.delete(key);
  }

  #held(key: string, claim: string): Entry<R> | undefined {
    const e = this.#entries.get(key);
    return e?.state === 'running' && e.claim === claim ? e : undefined;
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
