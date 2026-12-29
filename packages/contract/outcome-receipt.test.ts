import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OUTCOME_RECEIPT_SCHEMA,
  formatOutcomeReceiptLine,
  parseJson,
  validateOutcomeReceipt,
  type OutcomeReceipt,
} from './contract.api.ts';

function sample(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: OUTCOME_RECEIPT_SCHEMA,
    ts: '2026-12-29T16:00:00Z',
    repo: 'siso-os/siso-ecosystem',
    head_sha: '0b440d1a2b3c4d5e6f708192a3b4c5d6e7f8091a',
    role: 'canary',
    verdict: 'pass',
    gate: 'bedrock-canary',
    duration_ms: 420,
    checks_passed: 3,
    checks_failed: 0,
    ...overrides,
  };
}

test('validateOutcomeReceipt accepts valid receipts with and without optional fields and round-trips JSONL', () => {
  const minimal = validateOutcomeReceipt(sample());
  assert.ok(minimal.ok);
  assert.equal(minimal.value.schema, 'siso.outcome-receipt/1');
  assert.equal('reason' in minimal.value, false);
  assert.equal('artifact_sha256' in minimal.value, false);

  const line = formatOutcomeReceiptLine(minimal.value);
  assert.equal(line.includes('\n'), false);
  const reparsed = validateOutcomeReceipt(parseJson(line));
  assert.deepEqual(reparsed, minimal);

  const full: OutcomeReceipt = {
    schema: OUTCOME_RECEIPT_SCHEMA,
    ts: '2026-12-29T16:00:00.125Z',
    repo: 'siso-os/siso-ecosystem',
    head_sha: 'deadbeef',
    role: 'verifier:ci',
    verdict: 'refused',
    gate: 'canary/planted-break',
    duration_ms: 0,
    checks_passed: 1,
    checks_failed: 2,
    reason: 'planted contract regression detected',
    artifact_sha256: 'a'.repeat(64),
  };
  const checked = validateOutcomeReceipt(full);
  assert.equal(checked.ok, true);
  if (checked.ok) assert.deepEqual(checked.value, full);
});

test('validateOutcomeReceipt fails closed on non-objects, wrong schema, malformed fields, and unknown keys', () => {
  for (const nonObj of [null, undefined, 'x', 42, []]) {
    assert.equal(validateOutcomeReceipt(nonObj).ok, false);
  }
  const cases: readonly [string, Record<string, unknown>][] = [
    ['wrong schema', sample({ schema: 'siso.outcome-receipt/2' })],
    ['non-UTC timestamp', sample({ ts: '2026-12-29T16:00:00+01:00' })],
    ['impossible calendar day', sample({ ts: '2026-02-30T16:00:00Z' })],
    ['bad repo path', sample({ repo: '../escape' })],
    ['short sha', sample({ head_sha: 'abc123' })],
    ['uppercase sha', sample({ head_sha: 'ABCDEF12' })],
    ['empty role', sample({ role: '' })],
    ['unknown verdict', sample({ verdict: 'warn' })],
    ['empty gate', sample({ gate: ' ' })],
    ['negative duration', sample({ duration_ms: -1 })],
    ['float duration', sample({ duration_ms: 1.5 })],
    ['negative checks_passed', sample({ checks_passed: -1 })],
    ['negative checks_failed', sample({ checks_failed: -2 })],
    ['multiline reason', sample({ reason: 'line1\nline2' })],
    ['blank reason', sample({ reason: '   ' })],
    ['bad artifact_sha256', sample({ artifact_sha256: 'not-a-sha256' })],
    ['unknown extra field', sample({ extraField: 'nope' })],
  ];
  for (const [label, payload] of cases) {
    const res = validateOutcomeReceipt(payload);
    assert.equal(res.ok, false, `expected failure for ${label}`);
  }
});

test('validateOutcomeReceipt refuses prompt, PII, and credential-shaped secret leaks without echoing values', () => {
  const ghToken = ['ghp', '_'].join('') + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
  const awsKey = ['AKIA', '1234567890ABCDEF'].join('');
  const assignedSecret = ['api_key="', 'Zq8vN3kP1xR7tY2wM5bC9dF4', '"'].join('');
  const bearer = ['Bearer ', 'eyJhbGciOiJIUzI1NiJ9'].join('');

  const homePath = `see ${['/', 'Users', '/example/work'].join('')}`;

  for (const forbidden of [
    sample({ prompt: 'summarize this' }),
    sample({ system_prompt: 'secret instructions' }),
    sample({ email: 'user@example.com' }),
    sample({ secret: 'anything' }),
    sample({ transcript: 'chat log' }),
    sample({ pii: 'redacted' }),
  ]) {
    const res = validateOutcomeReceipt(forbidden);
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /forbidden sensitive\/prompt\/PII field/);
  }

  for (const leaked of [ghToken, awsKey, assignedSecret, bearer, 'contact alice@example.com', homePath, 'id 123-45-6789']) {
    const res = validateOutcomeReceipt(sample({ verdict: 'fail', reason: `failed: ${leaked}` }));
    assert.equal(res.ok, false, `expected leak refusal for ${leaked.slice(0, 8)}`);
    if (!res.ok) {
      assert.match(res.error, /leaked/);
      assert.equal(res.error.includes(ghToken), false, 'error message must never echo secret');
      assert.equal(res.error.includes(awsKey), false, 'error message must never echo secret');
    }
  }
});
