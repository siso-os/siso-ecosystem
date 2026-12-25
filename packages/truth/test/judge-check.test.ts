import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkJudgeRun, type JudgeRun } from '../index.ts';

const CLEAN: JudgeRun = {
  authorFamily: 'anthropic',
  judgeFamily: 'google',
  pairwise: true,
  orderSwapped: true,
  batchSize: 1,
  humanLabelCount: 50,
  humanAgreement: 0.86,
  includesNegativeControl: true,
};

test('judge-check accepts a cross-family, order-swapped, single-item, calibrated judge with a fake control', () => {
  assert.deepEqual(checkJudgeRun(CLEAN), []);
  assert.deepEqual(checkJudgeRun({ ...CLEAN, pairwise: false, orderSwapped: false }), []);
});

test('judge-check rejects self-bias, single-order pairwise, batching, low calibration and missing fake control', () => {
  const rules = (r: JudgeRun): string[] => checkJudgeRun(r).map((f) => f.rule);
  assert.deepEqual(rules({ ...CLEAN, judgeFamily: 'Anthropic' }), ['same-family']);
  assert.deepEqual(rules({ ...CLEAN, orderSwapped: false }), ['no-order-swap']);
  assert.deepEqual(rules({ ...CLEAN, batchSize: 24 }), ['batched-judging']);
  assert.deepEqual(rules({ ...CLEAN, humanLabelCount: 5 }), ['uncalibrated-count']);
  assert.deepEqual(rules({ ...CLEAN, humanAgreement: 0.62 }), ['low-agreement']);
  assert.deepEqual(rules({ ...CLEAN, includesNegativeControl: false }), ['no-negative-control']);
});
