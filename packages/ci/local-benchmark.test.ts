import assert from 'node:assert/strict';
import { test } from 'node:test';
import { benchmarkLocal } from './local-benchmark.ts';
import type { LocalBenchSample } from './local-benchmark.ts';

function sample(n: number): LocalBenchSample {
  return {
    profile: 'host-a/warm', coverage: 'suite-a', commandWallMs: 80 + n,
    receipt: {
      schema: 'siso.ci-local/1', mode: 'focus', head: 'a', base: 'b', key: 'snapshot', runId: String(n),
      status: 'passed', executed: true, graphHit: false, shared: false, changed: ['a.ts'],
      queueMs: 2, prepareMs: 8, workMs: 60, wallMs: 70, run: { code: 0, timedOut: false, ms: 60 },
      selection: { mode: 'affected', tests: ['a.test.ts'], shadow: [], reasons: [] },
    },
  };
}

const cohort = Array.from({ length: 21 }, (_, i) => sample(i));
test('nearest-rank command percentiles include startup and never add nested walls', () => {
  const r = benchmarkLocal(cohort, 100);
  assert.deepEqual(r.commandMs, { p50: 90, p95: 99, max: 100 });
  assert.equal(r.engineMs.p95, 70);
  assert.equal(r.p95UnderLimit, true);
  assert.equal(r.misses, 1);
  assert.equal(benchmarkLocal([...cohort.slice(0, 19), sample(25), sample(26)], 100).p95UnderLimit, false);
});
test('no silent removal of failed, shared, duplicate, partial or mismatched observations', () => {
  const a = sample(25);
  const check = (b: LocalBenchSample) => assert.throws(() => benchmarkLocal([...cohort, b], 100));
  check(sample(0));
  check({ ...a, receipt: { ...a.receipt, selection: { mode: 'affected', tests: [], shadow: [], reasons: [] } } });
  check({ ...a, coverage: 'other' });
  check({ ...a, profile: 'cold' });
  check({ ...a, commandWallMs: NaN });
  check({ ...a, commandWallMs: 1 });
  for (const field of [{ shared: true }, { mode: 'plan' }, { executed: false }, { status: 'failed' }, { key: 'other' },
    { graphHit: true }, { workMs: 0 }, { run: { code: 0, timedOut: true, ms: 60 } }] as const) {
    check({ ...a, receipt: { ...a.receipt, ...field } });
  }
  assert.throws(() => benchmarkLocal(cohort.slice(0, 19), 100));
  assert.throws(() => benchmarkLocal(cohort, 0));
});
