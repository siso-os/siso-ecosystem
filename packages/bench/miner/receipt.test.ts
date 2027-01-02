import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import {
  canonicalBody, parseTombstones, signReceipt, verifyReceipt, witness, type ReceiptBody,
} from './index.ts';

const keys = generateKeyPairSync('ed25519');
const body: ReceiptBody = {
  schema: 'siso.bench-receipt/2', nonce: 'nonce-1', previousHead: null, sequence: 1,
  revision: 'a'.repeat(40), evidenceSha256: 'b'.repeat(64),
  suite: { version: 'v1', id: 'B20', caseCount: 20, digest: 'c'.repeat(64) },
  metrics: [{ id: 'p95', unit: 'ms', passed: true, value: 123.5 }, { id: 'bugs', unit: 'count', passed: true, value: 0 }],
};

test('canonical body sorts keys and metric sets, witness and signature match an independent wire encoding', () => {
  const expected = JSON.stringify({
    evidenceSha256: 'b'.repeat(64),
    metrics: [{ id: 'bugs', passed: true, unit: 'count', value: 0 }, { id: 'p95', passed: true, unit: 'ms', value: 123.5 }],
    nonce: 'nonce-1', previousHead: null, revision: 'a'.repeat(40), schema: 'siso.bench-receipt/2', sequence: 1,
    suite: { caseCount: 20, digest: 'c'.repeat(64), id: 'B20', version: 'v1' },
  });
  assert.equal(canonicalBody(body), expected);
  assert.equal(canonicalBody({ ...body, metrics: body.metrics.toReversed() }), expected);
  assert.equal(body.metrics[0]?.id, 'p95');
  const digest = createHash('sha256').update('siso.bench-receipt/2\0' + expected).digest('hex');
  assert.equal(witness(body), digest);
  const signed = signReceipt(body, keys.privateKey);
  assert.equal(signed.witness, digest);
  assert.ok(verify(null, Buffer.from(digest), keys.publicKey, Buffer.from(signed.ed25519, 'base64')));
  assert.deepEqual(verifyReceipt(JSON.stringify({ ...signed, body }), keys.publicKey), signed);
});

test('signature required, verifier pins the algorithm and key, body tampering cannot be rehashed away', () => {
  const other = generateKeyPairSync('ed25519'), wrong = generateKeyPairSync('ed448');
  const signed = signReceipt(body, keys.privateKey);
  const edited = { ...body, nonce: 'nonce-2' };
  for (const invalid of [
    null, { body }, { body, witness: signed.witness }, { body, witness: signed.witness, hmac: 'aa' },
    { ...signed, unknown: 1 }, { ...signed, ed25519: null }, { ...signed, ed25519: signed.ed25519 + ' ' },
    { ...signed, body: edited }, { ...signed, body: edited, witness: witness(edited) },
    { ...signed, ed25519: signReceipt(body, other.privateKey).ed25519 },
  ]) assert.throws(() => verifyReceipt(invalid, keys.publicKey));
  for (const k of [other.publicKey, wrong.publicKey, keys.privateKey]) assert.throws(() => verifyReceipt(signed, k));
  for (const k of [wrong.privateKey, keys.publicKey]) assert.throws(() => signReceipt(body, k));
  const wire = JSON.stringify(signed);
  assert.throws(() => verifyReceipt(wire.replace('"id":', '"\\u0069d":"ignored","id":'), keys.publicKey), /duplicate key/);
});

test('schema refuses unknown, duplicate, non-finite, unsafe, fractional sequence and missing fields before signing', () => {
  const metric = body.metrics[0];
  assert.ok(metric);
  const invalid = [
    { extra: true }, { schema: 'siso.bench-receipt/1' }, { nonce: ' ' }, { revision: 'x' }, { evidenceSha256: 'B'.repeat(64) },
    { sequence: 0 }, { sequence: 1.1 }, { sequence: 2 ** 53 }, { previousHead: '' }, { suite: { ...body.suite, caseCount: -1 } },
    { suite: { ...body.suite, extra: true } }, { suite: { ...body.suite, digest: 'not-a-digest' } },
    { metrics: [] }, { metrics: [metric, metric] }, { metrics: [{ ...metric, extra: 'x' }] },
    { metrics: [{ ...metric, passed: 1 }] }, { metrics: [{ ...metric, unit: '' }] },
    ...[null, Number.NaN, -Infinity, Infinity, 2 ** 53, -(2 ** 53), '3'].map(value => ({ metrics: [{ ...metric, value }] })),
  ];
  for (const change of invalid) {
    const wire = { body: { ...body, ...change }, witness: '', ed25519: '' };
    assert.throws(() => verifyReceipt(wire, keys.publicKey), err => err instanceof TypeError && err.message !== 'witness mismatch');
  }
  assert.throws(() => signReceipt({ ...body, sequence: 0 }, keys.privateKey));
});

test('shared tombstone parser preserves zero and pinpoints malformed JSONL rows', () => {
  const row = {
    schema: 'siso.evolve-tombstone/1', goalId: 'bugs', hypothesisId: 'trial', signature: 'text', summary: 'use cache',
    reason: 'regression', median: 1, currentBest: 0, timestamp: '2026-12-01T00:00:00Z',
  };
  assert.deepEqual(parseTombstones('\n' + JSON.stringify(row) + '\n'), [row]);
  for (const bad of ['{', 'null', '{}', JSON.stringify({ ...row, signature: 4 }), JSON.stringify({ ...row, median: null })]) {
    assert.throws(() => parseTombstones('\n' + bad), /line 2/);
  }
});
