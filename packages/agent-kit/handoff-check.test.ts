import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkHandoff, type HandoffPacket } from './handoff-check.ts';

const CLEAN_DONE: HandoffPacket = {
  ownerRequest: 'Fix the flaky test in checkout and keep the public API unchanged.',
  ownerRequestVerbatim: true,
  status: 'done',
  provenDone: ['checkout.test.ts passed 3/3 on build box'],
  nextStep: '',
  failedAttempts: ['increasing timeout did not fix race'],
  unchecked: [],
};

test('handoff-check accepts complete done and in-progress packets carrying the verbatim owner request', () => {
  assert.deepEqual(checkHandoff(CLEAN_DONE), []);
  assert.deepEqual(checkHandoff({
    ...CLEAN_DONE,
    status: 'in-progress',
    nextStep: 'Run checkout.test.ts under TZ=UTC on Linux',
    unchecked: ['Safari mobile layout'],
  }), []);
});

test('handoff-check rejects missing/paraphrased asks, missing next step, unproven done and done with unchecked items', () => {
  const rules = (p: HandoffPacket): string[] => checkHandoff(p).map((f) => f.rule);
  assert.deepEqual(rules({ ...CLEAN_DONE, ownerRequest: '   ' }), ['missing-owner-request']);
  assert.deepEqual(rules({ ...CLEAN_DONE, ownerRequestVerbatim: false }), ['paraphrased-owner-request']);
  assert.deepEqual(rules({ ...CLEAN_DONE, status: 'blocked', nextStep: '' }), ['missing-next-step']);
  assert.deepEqual(rules({ ...CLEAN_DONE, provenDone: [] }), ['done-without-proof']);
  assert.deepEqual(rules({ ...CLEAN_DONE, unchecked: ['billing webhook'] }), ['done-with-unchecked']);
});
