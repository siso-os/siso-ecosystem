import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRunBudget, type RunBudget } from '../index.ts';

const CLEAN: RunBudget = {
  maxWallMs: 3_600_000,
  maxSteps: 120,
  maxCostMinor: 500,
  stopOnCap: true,
  checkpointPath: '.siso/run-checkpoint.json',
  pollingWithoutWake: false,
};

test('run-budget accepts a bounded, hard-capped, checkpointed run with reactive wake-up', () => {
  assert.deepEqual(checkRunBudget(CLEAN), []);
});

test('run-budget rejects missing/float caps, soft caps, missing checkpoint and polling loops', () => {
  const rules = (b: RunBudget): string[] => checkRunBudget(b).map((f) => f.rule);
  assert.deepEqual(rules({ ...CLEAN, maxWallMs: 0 }), ['missing-wall-cap']);
  assert.deepEqual(rules({ ...CLEAN, maxSteps: -1 }), ['missing-step-cap']);
  assert.deepEqual(rules({ ...CLEAN, maxCostMinor: Number.parseFloat('2.5') }), ['bad-cost-cap']);
  assert.deepEqual(rules({ ...CLEAN, stopOnCap: false }), ['soft-cap']);
  assert.deepEqual(rules({ ...CLEAN, checkpointPath: '   ' }), ['no-checkpoint']);
  assert.deepEqual(rules({ ...CLEAN, pollingWithoutWake: true }), ['polling-without-wake']);
});
