import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sha256 } from '../contract/contract.api.ts';
import { EVAL_RECEIPT_SCHEMA, computeSkillSha256, isVerifiedEvalReceipt, vendorFamily, verifyEvalReceipt } from './receipt.ts';
import type { ReceiptProblem } from './receipt.ts';

const dir = mkdtempSync(join(tmpdir(), 'eval-receipt-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
const skillPath = join(dir, 'SKILL.md');
writeFileSync(skillPath, '---\nname: example-skill\n---\n# Example skill\nDo the thing, then prove it.\n');
const skillBytes = (): Buffer => readFileSync(skillPath);
const codes = (ps: readonly ReceiptProblem[]): string[] => ps.map((p) => p.code).toSorted();

const runnerReceipt = (): Record<string, unknown> => ({
  schema: EVAL_RECEIPT_SCHEMA,
  planSha256: sha256('eval plan: example-skill v1, 3 checks, k=2'),
  skillSha256: computeSkillSha256(skillBytes()),
  authorVendor: 'anthropic',
  judgeVendor: 'openai',
  k: 2,
  trials: [
    { trialId: 't1', arm: 'treatment', passed: true, checksPassed: 3, checksTotal: 3 },
    { trialId: 't2', arm: 'treatment', passed: true, checksPassed: 3, checksTotal: 3 },
    { trialId: 'c1', arm: 'control', passed: false, checksPassed: 1, checksTotal: 3 },
  ],
  judgeVerdicts: [
    { trialId: 't1', winner: 'treatment', rubricPassed: true },
    { trialId: 't2', winner: 'treatment', rubricPassed: true },
  ],
  passRate: 1,
  passK: true,
});

test('a hand-typed legacy receipt with no plan, skill hash, trials or verdicts fails with exact codes', () => {
  const legacy = { k: 2, passK: true, passRate: 1, authorVendor: 'anthropic', judgeVendor: 'openai' };
  assert.deepEqual(codes(verifyEvalReceipt(legacy, skillBytes())),
    ['PLAN_SHA_MISSING', 'SCHEMA_MISMATCH', 'SKILL_SHA_MISSING', 'TRIALS_MISSING', 'VERDICTS_MISSING']);
  assert.equal(isVerifiedEvalReceipt(legacy, skillBytes()), false);
  assert.deepEqual(codes(verifyEvalReceipt(undefined, skillBytes())), ['RECEIPT_NOT_OBJECT']);
});

test('a complete runner-made receipt bound to the live SKILL.md bytes passes with zero problems', () => {
  assert.deepEqual(verifyEvalReceipt(runnerReceipt(), skillBytes()), []);
  assert.equal(isVerifiedEvalReceipt(runnerReceipt(), skillBytes()), true);
});

test('mutating one byte of SKILL.md fails the receipt with SKILL_SHA_MISMATCH', () => {
  const receipt = runnerReceipt();
  const bytes = skillBytes();
  bytes[10] = (bytes[10] ?? 0) ^ 0x20;
  writeFileSync(skillPath, bytes);
  try {
    assert.deepEqual(codes(verifyEvalReceipt(receipt, skillBytes())), ['SKILL_SHA_MISMATCH']);
  } finally {
    bytes[10] = (bytes[10] ?? 0) ^ 0x20;
    writeFileSync(skillPath, bytes);
  }
  assert.deepEqual(verifyEvalReceipt(receipt, skillBytes()), []);
});

test('the same vendor family for author and judge fails with SAME_VENDOR_JUDGE', () => {
  assert.deepEqual(codes(verifyEvalReceipt({ ...runnerReceipt(), judgeVendor: ' Anthropic ' }, skillBytes())), ['SAME_VENDOR_JUDGE']);
  assert.deepEqual(codes(verifyEvalReceipt({ ...runnerReceipt(), judgeVendor: 'claude-opus' }, skillBytes())), ['SAME_VENDOR_JUDGE']);
  assert.equal(vendorFamily('openai-gpt-5'), vendorFamily('codex'));
});

test('claiming passK true when one treatment trial failed fails with PASS_K_MISMATCH', () => {
  const r = runnerReceipt();
  const trials = [
    { trialId: 't1', arm: 'treatment', passed: true, checksPassed: 3, checksTotal: 3 },
    { trialId: 't2', arm: 'treatment', passed: false, checksPassed: 2, checksTotal: 3 },
    { trialId: 'c1', arm: 'control', passed: false, checksPassed: 1, checksTotal: 3 },
  ];
  assert.deepEqual(codes(verifyEvalReceipt({ ...r, trials, passRate: 0.5 }, skillBytes())), ['PASS_K_MISMATCH', 'PASS_K_NOT_MET']);
  assert.deepEqual(codes(verifyEvalReceipt({ ...r, trials }, skillBytes())), ['PASS_K_MISMATCH', 'PASS_K_NOT_MET', 'PASS_RATE_MISMATCH']);
});

test('structural forgeries fail: zero plan hash, k < 2, too few trials, inconsistent trial, unknown verdict trial', () => {
  const r = runnerReceipt();
  assert.deepEqual(codes(verifyEvalReceipt({ ...r, planSha256: '0'.repeat(64) }, skillBytes())), ['PLAN_SHA_INVALID']);
  assert.ok(codes(verifyEvalReceipt({ ...r, k: 1 }, skillBytes())).includes('K_INVALID'));
  const one = [{ trialId: 't1', arm: 'treatment', passed: true, checksPassed: 3, checksTotal: 3 }];
  assert.deepEqual(codes(verifyEvalReceipt({ ...r, trials: one, judgeVerdicts: [{ trialId: 't1', winner: 'tie', rubricPassed: true }] }, skillBytes())),
    ['CONTROL_TRIALS_MISSING', 'PASS_K_MISMATCH', 'PASS_K_NOT_MET', 'TRIALS_TOO_FEW', 'VERDICTS_TOO_FEW']);
  const liar = [{ trialId: 't1', arm: 'treatment', passed: true, checksPassed: 1, checksTotal: 3 },
    { trialId: 't2', arm: 'treatment', passed: true, checksPassed: 3, checksTotal: 3 },
    { trialId: 'c1', arm: 'control', passed: false, checksPassed: 1, checksTotal: 3 }];
  assert.deepEqual(codes(verifyEvalReceipt({ ...r, trials: liar }, skillBytes())), ['TRIAL_INCONSISTENT']);
  const ghost = [{ trialId: 't1', winner: 'treatment', rubricPassed: true }, { trialId: 'zz', winner: 'treatment', rubricPassed: true }];
  assert.deepEqual(codes(verifyEvalReceipt({ ...r, judgeVerdicts: ghost }, skillBytes())), ['VERDICT_COVERAGE_MISSING', 'VERDICT_UNKNOWN_TRIAL']);
});

test('planted attack: 2 treatment trials, 0 controls, and 2 duplicate failed-rubric control verdicts MUST fail closed', () => {
  const r = runnerReceipt();
  const attack = {
    ...r,
    trials: [
      { trialId: 't1', arm: 'treatment', passed: true, checksPassed: 3, checksTotal: 3 },
      { trialId: 't2', arm: 'treatment', passed: true, checksPassed: 3, checksTotal: 3 },
    ],
    judgeVerdicts: [
      { trialId: 't1', winner: 'control', rubricPassed: false },
      { trialId: 't1', winner: 'control', rubricPassed: false },
    ],
  };
  const got = new Set(codes(verifyEvalReceipt(attack, skillBytes())));
  assert.ok(got.has('CONTROL_TRIALS_MISSING'), 'must require control arm');
  assert.ok(got.has('VERDICT_DUPLICATE'), 'must reject duplicate verdict trialId');
  assert.ok(got.has('VERDICT_RUBRIC_FAILED'), 'must reject failed rubric');
  assert.ok(got.has('VERDICT_TREATMENT_LOST'), 'must reject verdict favoring control');
  assert.ok(got.has('VERDICT_COVERAGE_MISSING'), 'must require verdict for every treatment trial');
});
