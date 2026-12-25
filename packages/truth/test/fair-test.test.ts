import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFairTest, type FairTestPlan } from '../index.ts';

const TASKS = Array.from({ length: 12 }, (_, i) => `t-${String(i + 1)}`);
const CLEAN: FairTestPlan = {
  aaNullPassed: true,
  metricDeclaredBeforeRun: true,
  controlTasks: TASKS,
  treatmentTasks: [...TASKS].toReversed(),
  seed: 42,
  stoppedEarly: false,
};

test('fair-test accepts a paired, seeded, A/A-checked run completed to its full sample size', () => {
  assert.deepEqual(checkFairTest(CLEAN), []);
});

test('fair-test rejects missing A/A, post-hoc metric, unpaired arms, tiny sample, unpinned seed and early stopping', () => {
  const rules = (p: FairTestPlan): string[] => checkFairTest(p).map((f) => f.rule);
  assert.deepEqual(rules({ ...CLEAN, aaNullPassed: false }), ['aa-null-failed']);
  assert.deepEqual(rules({ ...CLEAN, metricDeclaredBeforeRun: false }), ['metric-not-declared']);
  assert.deepEqual(rules({ ...CLEAN, treatmentTasks: [...TASKS.slice(1), 'other'] }), ['unpaired-tasks']);
  assert.deepEqual(rules({ ...CLEAN, controlTasks: TASKS.slice(0, 4), treatmentTasks: TASKS.slice(0, 4) }), ['too-few-tasks']);
  assert.deepEqual(rules({ ...CLEAN, seed: null }), ['unpinned-seed']);
  assert.deepEqual(rules({ ...CLEAN, stoppedEarly: true }), ['early-stop']);
});
