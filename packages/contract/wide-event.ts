// Wide events: one structured record per unit of work (a request, a job, a release step), carrying every field a later
// question might need, emitted exactly once when the work ends, instead of many scattered log lines. Bounded by
// construction: at most `maxFields` keys (extra keys are counted in `dropped`, never silently lost), keys are dotted
// lowercase names, values are scalars, strings are cut to `maxValueChars`. The clock and the sink are injected, so the
// contract stays free of wall-clock reads and I/O.
import { InvariantError, invariant } from './assert.ts';

export type FieldValue = string | number | boolean | null;
export type Outcome = 'ok' | 'error';

export interface WideEventRecord {
  readonly name: string;
  readonly outcome: Outcome;
  readonly durationMs: number;
  readonly fields: Readonly<Record<string, FieldValue>>;
  /** Fields refused because the event was full: a non-zero count is itself a finding. */
  readonly dropped: number;
}

export interface WideEventOptions {
  readonly now: () => number;
  readonly emit: (event: WideEventRecord) => void;
  readonly maxFields?: number;
  readonly maxValueChars?: number;
}

export const WIDE_EVENT_LIMITS = { maxFields: 128, maxValueChars: 1024 } as const;
const KEY = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;

export class WideEvent {
  readonly #name: string;
  readonly #o: WideEventOptions;
  readonly #start: number;
  readonly #fields = new Map<string, FieldValue>();
  readonly #maxFields: number;
  readonly #maxChars: number;
  #dropped = 0;
  #outcome: Outcome = 'ok';
  #finished = false;

  constructor(name: string, opts: WideEventOptions) {
    invariant(KEY.test(name), `wide event: name '${name}' must be a dotted lowercase key`);
    this.#name = name;
    this.#o = opts;
    this.#maxFields = opts.maxFields ?? WIDE_EVENT_LIMITS.maxFields;
    this.#maxChars = opts.maxValueChars ?? WIDE_EVENT_LIMITS.maxValueChars;
    invariant(Number.isSafeInteger(this.#maxFields) && this.#maxFields > 0, 'wide event: maxFields must be a positive integer');
    this.#start = opts.now();
  }

  /** Adds or overwrites one field. Overwriting never counts against the cap. */
  set(key: string, value: FieldValue): this {
    if (this.#finished) throw new InvariantError(`wide event '${this.#name}': set('${key}') after finish`);
    invariant(KEY.test(key), `wide event '${this.#name}': key '${key}' must be a dotted lowercase key`);
    invariant(typeof value !== 'number' || Number.isFinite(value), `wide event '${this.#name}': '${key}' must be a finite number`);
    if (!this.#fields.has(key) && this.#fields.size >= this.#maxFields) {
      this.#dropped++;
      return this;
    }
    this.#fields.set(key, typeof value === 'string' && value.length > this.#maxChars ? `${value.slice(0, this.#maxChars)}…` : value);
    return this;
  }

  setAll(fields: Readonly<Record<string, FieldValue>>): this {
    for (const [k, v] of Object.entries(fields)) this.set(k, v);
    return this;
  }

  /** Marks the work failed and records the error's type and message on the same event. */
  fail(error: unknown): this {
    this.#outcome = 'error';
    const e = error instanceof Error ? error : new Error(String(error));
    return this.set('error.type', e.name).set('error.message', e.message);
  }

  /** Emits the one record. A second call is a bug, never a second event. */
  finish(): WideEventRecord {
    if (this.#finished) throw new InvariantError(`wide event '${this.#name}': finished twice`);
    this.#finished = true;
    const record: WideEventRecord = Object.freeze({
      name: this.#name,
      outcome: this.#outcome,
      durationMs: Math.max(0, this.#o.now() - this.#start),
      fields: Object.freeze(Object.fromEntries(this.#fields)),
      dropped: this.#dropped,
    });
    this.#o.emit(record);
    return record;
  }
}

/** Runs `work` inside one wide event: emitted once whether the work returns or throws, and the throw still propagates. */
export async function withWideEvent<T>(name: string, opts: WideEventOptions, work: (event: WideEvent) => Promise<T>): Promise<T> {
  const event = new WideEvent(name, opts);
  try {
    return await work(event);
  } catch (error) {
    event.fail(error);
    throw error;
  } finally {
    event.finish();
  }
}
