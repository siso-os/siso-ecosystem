// Rewrite parity (GitHub Scientist, "Move Fast and Fix Things"; Anthropic's Messages API port to Rust, Nov 2026): run the
// old path (control) and the new one (candidate) on the same live reads, ALWAYS return the control's answer, and record
// every difference. Each difference is reduced to its shape (stage, the first differing JSON path with array indexes
// folded to [], and the kind of difference), hashed into a fingerprint, and an agent is woken once per NEW fingerprint,
// so one bug class across 1,000 rows is one wake-up, not 1,000. A candidate that throws is a mismatch, never an outage.
// The old path may be deleted only after zero mismatches at 100% sampling for a full window (GitHub held 24 h); any
// mismatch restarts the clock. Pure: the sampler and the clock are injected, so a test replays exactly.
import { sha256 } from '../../contract/contract.api.ts';

export type DiffKind = 'type' | 'value' | 'missing' | 'extra' | 'length' | 'throw';
export interface Shape { readonly stage: string; readonly path: string; readonly kind: DiffKind }

const kindOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** The first difference between two JSON-like values, depth first with object keys sorted; null when equal. */
export function firstDiff(a: unknown, b: unknown, path = '$'): Omit<Shape, 'stage'> | null {
  const ka = kindOf(a);
  if (ka !== kindOf(b)) return { path, kind: 'type' };
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const d = firstDiff(a[i], b[i], `${path}[]`); if (d) return d; }
    return a.length === b.length ? null : { path, kind: 'length' };
  }
  if (ka === 'object' && a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const ra = a as Record<string, unknown>;
    const rb = b as Record<string, unknown>;
    for (const k of [...new Set([...Object.keys(ra), ...Object.keys(rb)])].toSorted()) {
      if (!(k in rb)) return { path: `${path}.${k}`, kind: 'missing' };
      if (!(k in ra)) return { path: `${path}.${k}`, kind: 'extra' };
      const d = firstDiff(ra[k], rb[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return Object.is(a, b) ? null : { path, kind: 'value' };
}

export const fingerprint = (s: Shape): string => sha256(`${s.stage}|${s.path}|${s.kind}`).slice(0, 12);

export interface Mismatch { readonly experiment: string; readonly fingerprint: string; readonly shape: Shape; readonly control: unknown; readonly candidate: unknown; readonly at: number }
export interface ExperimentOptions<I, O> {
  readonly name: string;
  readonly control: (input: I) => O | Promise<O>;
  readonly candidate: (input: I) => O | Promise<O>;
  /** 0..1: the share of calls that also run the candidate. Deletion needs 1. */
  readonly sampleRate: number;
  /** A uniform draw in [0, 1): a SeededRng's float in tests. */
  readonly sample: () => number;
  /** Monotonic ms: the clock for the zero-mismatch window. */
  readonly now: () => number;
  /** Called once per NEW fingerprint: the one wake-up per bug class. */
  readonly wake?: (m: Mismatch) => void;
  /** Normalise a result before comparing (drop timestamps, sort sets). Default: compare as is. */
  readonly view?: (o: O) => unknown;
  /** Which stage of a pipeline this experiment compares (route, serializer, query). Default: the name. */
  readonly stage?: string;
}
export interface ParityReport {
  readonly experiment: string; readonly calls: number; readonly samples: number; readonly mismatches: number;
  readonly fingerprints: readonly { readonly fingerprint: string; readonly shape: Shape; readonly count: number }[];
  readonly matchRate: number;
}

export class Experiment<I, O> {
  readonly #o: ExperimentOptions<I, O>;
  readonly #byPrint = new Map<string, { shape: Shape; count: number }>();
  #calls = 0;
  #samples = 0;
  #mismatches = 0;
  #cleanSince: number;
  #cleanSamples = 0;

  constructor(o: ExperimentOptions<I, O>) {
    if (!(o.sampleRate >= 0 && o.sampleRate <= 1)) throw new Error(`rewrite-parity: sampleRate ${o.sampleRate} is outside [0, 1]`);
    this.#o = o;
    this.#cleanSince = o.now();
  }

  /** The control's result, always; the candidate runs beside it on a sampled share and can never change the answer. */
  async run(input: I): Promise<O> {
    this.#calls++;
    const sampled = this.#o.sample() < this.#o.sampleRate;
    const [control, candidate] = await Promise.allSettled([
      Promise.resolve().then(() => this.#o.control(input)),
      sampled ? Promise.resolve().then(() => this.#o.candidate(input)) : Promise.resolve(undefined),
    ]);
    if (control.status === 'rejected') throw control.reason;
    if (!sampled) return control.value;
    this.#samples++;
    const view = this.#o.view ?? ((o: O): unknown => o);
    const stage = this.#o.stage ?? this.#o.name;
    const d = candidate.status === 'rejected'
      ? { path: `throw:${candidate.reason instanceof Error ? candidate.reason.name : typeof candidate.reason}`, kind: 'throw' as const }
      : firstDiff(view(control.value), view(candidate.value as O));
    if (d === null) { this.#cleanSamples++; return control.value; }
    this.#mismatches++;
    this.#cleanSince = this.#o.now();
    this.#cleanSamples = 0;
    const shape: Shape = { stage, ...d };
    const fp = fingerprint(shape);
    const seen = this.#byPrint.get(fp);
    if (seen) seen.count++;
    else {
      this.#byPrint.set(fp, { shape, count: 1 });
      this.#o.wake?.({ experiment: this.#o.name, fingerprint: fp, shape, control: control.value, candidate: candidate.status === 'fulfilled' ? candidate.value : String(candidate.reason), at: this.#o.now() });
    }
    return control.value;
  }

  report(): ParityReport {
    return {
      experiment: this.#o.name, calls: this.#calls, samples: this.#samples, mismatches: this.#mismatches,
      fingerprints: [...this.#byPrint].map(([fp, v]) => ({ fingerprint: fp, shape: v.shape, count: v.count })),
      matchRate: this.#samples === 0 ? 0 : (this.#samples - this.#mismatches) / this.#samples,
    };
  }

  /** The old path may go: 100% sampling, at least `minSamples` clean samples, and `windowMs` since the last mismatch. */
  readyToDelete(opts: { readonly windowMs: number; readonly minSamples: number }): { readonly ready: boolean; readonly why: string } {
    if (this.#o.sampleRate < 1) return { ready: false, why: `sampling ${this.#o.sampleRate * 100}%, deletion needs 100%` };
    if (this.#cleanSamples < opts.minSamples) return { ready: false, why: `${this.#cleanSamples} clean samples since the last mismatch, need ${opts.minSamples}` };
    const clean = this.#o.now() - this.#cleanSince;
    if (clean < opts.windowMs) return { ready: false, why: `clean for ${clean} ms, need ${opts.windowMs}` };
    return { ready: true, why: `zero mismatches for ${clean} ms over ${this.#cleanSamples} samples at 100%` };
  }
}
