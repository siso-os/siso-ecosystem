// Aggregate real local CI receipts from one workload. Raw paths and command output stay with the caller.
// Elapsed times nest: the CLI includes the engine, which includes queue, preparation and child wall time.
import type { LocalReport } from './engine.ts';

export interface LocalBenchSample {
  readonly receipt: LocalReport;
  readonly commandWallMs: number;
  /** Caller-provided host, toolchain and cache profile. Use separate cohorts for cold and warm runs. */
  readonly profile: string;
  /** Signature of the ordered check/test identities, excluding timings. */
  readonly coverage: string;
}

function distribution(values: number[]) {
  if (values.some(v => !Number.isFinite(v) || v < 0)) throw new Error('invalid duration');
  const sorted = values.toSorted((a, b) => a - b);
  const nearest = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? 0;
  return { p50: nearest(0.5), p95: nearest(0.95), max: nearest(1) };
}

/** Compare independent successful executions only. Failed requests must be reported separately, never silently dropped. */
export function benchmarkLocal(samples: readonly LocalBenchSample[], limitMs: number) {
  if (!Number.isFinite(limitMs) || limitMs <= 0) throw new Error('invalid deadline');
  const first = samples[0];
  if (!first || samples.length < 20) throw new Error('need at least 20 measured runs for p95');
  const cohort = ({ profile, coverage, receipt: r }: LocalBenchSample) =>
    JSON.stringify([profile, coverage, r.mode, r.base, r.head, r.key, r.graphHit, r.selection?.mode, r.selection?.tests, r.selection?.shadow]);
  const expected = cohort(first);
  const ids = new Set<string>();
  for (const sample of samples) {
    const r = sample.receipt;
    if (r.schema !== 'siso.ci-local/1' || !['audit', 'focus', 'pr'].includes(r.mode) || r.status !== 'passed' ||
        r.shared !== false || r.executed !== true || r.run?.code !== 0 || r.run.timedOut !== false ||
        !r.runId || ids.has(r.runId) || !r.selection || !r.key) throw new Error('expected distinct successful executions');
    if (r.mode !== 'pr' && !r.selection.tests.length && !(r.mode === 'audit' && r.selection.shadow.length)) {
      throw new Error('empty selection');
    }
    if (!sample.profile.trim() || !sample.coverage.trim() || cohort(sample) !== expected) throw new Error('incomparable benchmark inputs');
    if (r.run.ms !== r.workMs || r.workMs > r.wallMs + 1 || r.wallMs > sample.commandWallMs + 1 ||
        Math.abs(r.prepareMs + r.queueMs + r.workMs - r.wallMs) > 2) throw new Error('inconsistent timing');
    ids.add(r.runId);
  }
  const metric = (key: 'queueMs' | 'prepareMs' | 'workMs' | 'wallMs') => distribution(samples.map(s => s.receipt[key]));
  const commandMs = distribution(samples.map(s => s.commandWallMs));
  return {
    schema: 'siso.ci-local-benchmark/1' as const, mode: first.receipt.mode, samples: ids.size, limitMs,
    commandMs, engineMs: metric('wallMs'), queueMs: metric('queueMs'), prepareMs: metric('prepareMs'), workMs: metric('workMs'),
    p95UnderLimit: commandMs.p95 < limitMs, misses: samples.filter(s => s.commandWallMs >= limitMs).length,
  };
}
