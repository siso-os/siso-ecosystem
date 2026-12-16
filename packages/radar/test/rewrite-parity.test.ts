import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Experiment } from '../../truth/index.ts';

test('one null serialization bug across 1,000 reads, comparing per-row alerts with one alert per fingerprint', async t => {
  type Row = { id: number; currency: string | null };
  const alerts: string[] = [];
  const candidate = (row: Row) => ({ ...row, currency: row.currency ?? '' });
  const exp = new Experiment<Row, Row>({
    name: 'currency', control: row => row, candidate, sampleRate: 1, sample: () => 0, now: () => 0,
    wake: mismatch => alerts.push(mismatch.fingerprint),
  });
  let changed = 0, falsePositives = 0;
  for (let id = 0; id < 1000; id++) {
    const row = { id, currency: id % 5 ? 'USD' : null };
    const different = candidate(row).currency !== row.currency;
    if (different) changed++;
    const before = exp.report().mismatches;
    assert.deepEqual(await exp.run(row), row);
    const detected = exp.report().mismatches > before;
    if (!different && detected) falsePositives++;
    if (different) assert.equal(detected, true, 'a changed result must be reported');
  }
  const report = exp.report();
  assert.equal(report.samples, 1000);
  assert.equal(changed, 200);
  assert.equal(report.mismatches, changed + falsePositives);
  assert.ok(alerts.length > 0, 'silencing every alert is not deduplication');
  assert.equal(alerts.length, report.fingerprints.length);
  const controls = report.samples - changed;
  t.diagnostic('radar ' + JSON.stringify({ cases: changed, controls, baseline: changed - 1, misses: alerts.length - 1, falsePositives }));
});
