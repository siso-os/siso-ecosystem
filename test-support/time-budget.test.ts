import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timeBudget } from './time-budget.ts';

test('timeBudget scales a wall-clock threshold by SISO_TIME_SCALE and ignores a bad or shrinking scale', (t) => {
  const prev = process.env['SISO_TIME_SCALE'];
  t.after(() => { if (prev === undefined) delete process.env['SISO_TIME_SCALE']; else process.env['SISO_TIME_SCALE'] = prev; });
  delete process.env['SISO_TIME_SCALE'];
  assert.equal(timeBudget(50), 50);
  for (const [v, want] of [['4', 200], ['0.5', 50], ['nope', 50], ['-3', 50]] as const) {
    process.env['SISO_TIME_SCALE'] = v;
    assert.equal(timeBudget(50), want, v);
  }
});
