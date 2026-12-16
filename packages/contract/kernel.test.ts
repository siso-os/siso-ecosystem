// The kernel primitives: each parser accepts exactly its shape, refuses every unknown key, bad scalar and impossible
// time with a named error, and the helpers stay pure (time is an argument, digests are canonical).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Parsed } from './brand.ts';
import * as kernelApi from './kernel.api.ts';
import {
  EVENT_SCHEMA, FACT_SCHEMA, KERNEL_LIMITS, PIN_SCHEMA, RECEIPT_SCHEMA, VERDICTS, factHolds, fromWideEvent, instantMs, kernelDigest, parseFact,
  parseFields, parseIsoInstant, parseKernelEvent, parseKernelId, parseKernelJson, parseKernelReceipt, parsePin, parseSha256Hex,
  receiptSigningPayload,
} from './kernel.ts';
import type { IsoInstant } from './kernel.ts';

const HEX = 'a'.repeat(64);
const SIG = `${'A'.repeat(86)}==`;
const T0 = '2026-12-15T06:00:00Z';
const T1 = '2026-12-15T07:00:00.250Z';

function value<T>(p: Parsed<T>): T {
  if (!p.ok) assert.fail(p.error);
  return p.value;
}
function error<T>(p: Parsed<T>): string {
  if (p.ok) assert.fail('expected a parse error');
  return p.error;
}
const instant = (s: string): IsoInstant => value(parseIsoInstant(s));

const pin = { schema: PIN_SCHEMA, id: 'pin:node-22', target: 'node', digestSha256: HEX, pinnedAt: T0, source: 'nodejs.org' };
const receipt = { schema: RECEIPT_SCHEMA, id: 'r-1', subject: 'packages/contract', verdict: 'pass', inputsSha256: HEX, producedAt: T0 };
const event = { schema: EVENT_SCHEMA, id: 'e-1', kind: 'deploy.started', at: T0, fields: { 'build.ms': 12, ok: true, note: 'x', gone: null } };
const fact = { schema: FACT_SCHEMA, id: 'f-1', claim: 'main is green', value: true, evidenceRef: 'r-1', observedAt: T0 };

describe('scalars', () => {
  test('ids: 1..128 chars from [A-Za-z0-9._:@/-], starting with a letter or digit', () => {
    assert.equal(value(parseKernelId('a')), 'a');
    assert.equal(value(parseKernelId('Z9._:@/-x')), 'Z9._:@/-x');
    assert.equal(value(parseKernelId('a'.repeat(KERNEL_LIMITS.maxIdChars))).length, 128);
    assert.equal(error(parseKernelId('a'.repeat(129), 'pin.id')), 'pin.id: 129 chars is over 128');
    assert.equal(error(parseKernelId('')), 'id: expected a non-empty string');
    assert.equal(error(parseKernelId(7)), 'id: expected a non-empty string');
    assert.equal(error(parseKernelId('-a')), 'id: "-a" has a character outside [A-Za-z0-9._:@/-]');
    assert.match(error(parseKernelId('a b')), /outside/);
    assert.match(error(parseKernelId('a\nb')), /outside/);
  });

  test('instants: strict UTC with Z, optional 1-3 fractional digits, real calendar times only', () => {
    for (const ok of [T0, T1, '2024-02-29T23:59:59Z', '2026-01-01T00:00:00.1Z', '2026-01-01T00:00:00.123Z']) assert.equal(value(parseIsoInstant(ok)), ok);
    for (const bad of ['2026-12-15T06:00:00', '2026-12-15T06:00:00+00:00', '2026-12-15 06:00:00Z', '2026-12-15T06:00Z', '2026-12-15T06:00:00.1234Z',
      'x2026-12-15T06:00:00Z', '2026-12-15T06:00:00Zx']) {
      assert.equal(error(parseIsoInstant(bad, 'at')), `at: "${bad}" is not YYYY-MM-DDTHH:MM:SS[.sss]Z`);
    }
    for (const unreal of ['2026-02-29T00:00:00Z', '1900-02-29T00:00:00Z', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z',
      '2026-00-10T00:00:00Z', '2026-04-31T00:00:00Z', '2026-12-00T00:00:00Z', '2026-12-32T00:00:00Z',
      '2026-12-15T24:00:00Z', '2026-12-15T23:60:00Z', '2026-12-15T23:59:60Z']) {
      assert.equal(error(parseIsoInstant(unreal)), `time: "${unreal}" is not a real calendar time`);
    }
    assert.equal(value(parseIsoInstant('2024-02-29T00:00:00Z')), '2024-02-29T00:00:00Z');
    assert.equal(value(parseIsoInstant('2000-02-29T23:59:59Z')), '2000-02-29T23:59:59Z');
    assert.equal(error(parseIsoInstant(0)), 'time: expected an ISO-8601 UTC string');
    assert.equal(instantMs(instant(T1)) - instantMs(instant(T0)), 3_600_250);
  });

  test('sha256: exactly 64 lowercase hex chars', () => {
    assert.equal(value(parseSha256Hex(HEX)), HEX);
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 42]) {
      assert.equal(error(parseSha256Hex(bad, 'd')), 'd: expected 64 lowercase hex chars');
    }
  });
});

describe('Pin (siso.pin/1)', () => {
  test('parses a full pin, keeping every field', () => {
    assert.deepEqual(value(parsePin(pin)), pin);
  });

  test('refuses a non-object, a wrong schema and unknown keys', () => {
    assert.equal(error(parsePin([])), 'siso.pin/1: expected an object');
    assert.equal(error(parsePin(null)), 'siso.pin/1: expected an object');
    assert.equal(error(parsePin({ ...pin, schema: 'siso.pin/2' })), 'siso.pin/1: schema is "siso.pin/2"');
    assert.equal(error(parsePin({ ...pin, extra: 1, more: 2 })), 'siso.pin/1: unknown key(s) extra, more');
  });

  test('names the first bad field', () => {
    assert.equal(error(parsePin({ ...pin, id: '' })), 'pin.id: expected a non-empty string');
    assert.equal(error(parsePin({ ...pin, target: '  ' })), 'pin.target: expected a non-empty string');
    assert.equal(error(parsePin({ ...pin, digestSha256: 'x' })), 'pin.digestSha256: expected 64 lowercase hex chars');
    assert.match(error(parsePin({ ...pin, pinnedAt: 'yesterday' })), /^pin\.pinnedAt: /);
    assert.equal(error(parsePin({ ...pin, source: 3 })), 'pin.source: expected a non-empty string');
  });

  test('text fields cap at 1024 chars', () => {
    assert.equal(value(parsePin({ ...pin, source: 's'.repeat(KERNEL_LIMITS.maxTextChars) })).source.length, 1024);
    assert.equal(error(parsePin({ ...pin, source: 's'.repeat(1025) })), 'pin.source: 1025 chars is over 1024');
  });
});

describe('KernelReceipt (siso.receipt/1)', () => {
  test('parses unsigned and signed receipts and every verdict', () => {
    assert.deepEqual(value(parseKernelReceipt(receipt)), receipt);
    const signed = { ...receipt, signerKid: 'ci-2026', sig: SIG };
    assert.deepEqual(value(parseKernelReceipt(signed)), signed);
    for (const verdict of ['pass', 'fail', 'inconclusive']) assert.equal(value(parseKernelReceipt({ ...receipt, verdict })).verdict, verdict);
    assert.equal('sig' in value(parseKernelReceipt(receipt)), false);
  });

  test('refuses an unknown verdict, half a signature, a malformed sig and bad fields', () => {
    for (const verdict of ['PASS', 'ok', '', 1]) {
      assert.equal(error(parseKernelReceipt({ ...receipt, verdict })), 'receipt.verdict: expected one of pass, fail, inconclusive');
    }
    assert.equal(error(parseKernelReceipt({ ...receipt, sig: SIG })), 'receipt: signerKid and sig come together or not at all');
    assert.equal(error(parseKernelReceipt({ ...receipt, signerKid: 'k' })), 'receipt: signerKid and sig come together or not at all');
    assert.equal(error(parseKernelReceipt({ ...receipt, signerKid: 'k', sig: 'abc' })), 'receipt.sig: expected a base64 Ed25519 signature');
    assert.equal(error(parseKernelReceipt({ ...receipt, signerKid: 'k', sig: `${'A'.repeat(85)}==` })), 'receipt.sig: expected a base64 Ed25519 signature');
    assert.match(error(parseKernelReceipt({ ...receipt, signerKid: ' k', sig: SIG })), /^receipt\.signerKid: /);
    assert.equal(error(parseKernelReceipt({ ...receipt, inputsSha256: HEX.toUpperCase() })), 'receipt.inputsSha256: expected 64 lowercase hex chars');
    assert.equal(error(parseKernelReceipt({ ...receipt, subject: '' })), 'receipt.subject: expected a non-empty string');
    assert.match(error(parseKernelReceipt({ ...receipt, producedAt: T0.slice(0, -1) })), /^receipt\.producedAt: /);
    assert.equal(error(parseKernelReceipt({ ...receipt, id: 'r 1' })), 'receipt.id: "r 1" has a character outside [A-Za-z0-9._:@/-]');
    assert.equal(error(parseKernelReceipt({ ...receipt, witness: HEX })), 'siso.receipt/1: unknown key(s) witness');
  });

  test('the signing payload is canonical JSON without sig and binds every other field', () => {
    const signed = value(parseKernelReceipt({ ...receipt, signerKid: 'ci', sig: SIG }));
    const payload = receiptSigningPayload(signed);
    assert.equal(
      payload,
      '{"id":"r-1","inputsSha256":"' + HEX + '","producedAt":"' + T0
      + '","schema":"siso.receipt/1","signerKid":"ci","subject":"packages/contract","verdict":"pass"}',
    );
    assert.notEqual(receiptSigningPayload(value(parseKernelReceipt({ ...receipt, signerKid: 'ci', sig: SIG, verdict: 'fail' }))), payload);
  });
});

describe('KernelEvent (siso.event/1)', () => {
  test('parses an event with sorted fields, optional actor and trace', () => {
    const e = value(parseKernelEvent({ ...event, actor: 'staff:7', traceId: 'trace-1' }));
    assert.deepEqual(Object.keys(e.fields), ['build.ms', 'gone', 'note', 'ok']);
    assert.equal(e.actor, 'staff:7');
    assert.equal(e.traceId, 'trace-1');
    assert.equal('actor' in value(parseKernelEvent(event)), false);
  });

  test('refuses a bad kind, actor, field key, field value or too many fields', () => {
    for (const kind of ['Deploy', 'deploy.', '.deploy', 'deploy-started', '', 3]) {
      assert.equal(error(parseKernelEvent({ ...event, kind })), 'event.kind: expected dotted snake_case');
    }
    assert.match(error(parseKernelEvent({ ...event, actor: 'root' })), /^actor: /);
    assert.equal(error(parseKernelEvent({ ...event, fields: { 'Bad-Key': 1 } })), 'event.fields: key "Bad-Key" is not dotted snake_case');
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, {}, [], undefined]) {
      assert.equal(error(parseKernelEvent({ ...event, fields: { a: bad } })), 'event.fields.a: expected a string, finite number, boolean or null');
    }
    assert.equal(error(parseKernelEvent({ ...event, fields: [] })), 'event.fields: expected an object');
    assert.equal(error(parseKernelEvent({ schema: EVENT_SCHEMA, id: 'e', kind: 'k', at: T0 })), 'event.fields: expected an object');
    assert.match(error(parseKernelEvent({ ...event, traceId: '' })), /^event\.traceId: /);
    assert.match(error(parseKernelEvent({ ...event, at: '2026-12-15' })), /^event\.at: /);
  });

  test('fields cap at 128 keys', () => {
    const many = (n: number): Record<string, number> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, i]));
    assert.equal(Object.keys(value(parseFields(many(KERNEL_LIMITS.maxFields)))).length, 128);
    assert.equal(error(parseFields(many(129))), 'fields: 129 fields is over 128');
  });

  test('fromWideEvent lifts name, fields, outcome, duration and dropped', () => {
    const rec = { name: 'http.request', outcome: 'error' as const, durationMs: 42, dropped: 1, fields: { 'http.status': 500 } };
    const e = value(fromWideEvent(rec, { id: 'e-9', at: T0, actor: 'system:api', traceId: 't-9' }));
    assert.equal(e.kind, 'http.request');
    assert.deepEqual(e.fields, { dropped: 1, duration_ms: 42, 'http.status': 500, outcome: 'error' });
    assert.equal(e.actor, 'system:api');
    assert.equal('traceId' in value(fromWideEvent(rec, { id: 'e-9', at: T0 })), false);
    assert.match(error(fromWideEvent(rec, { id: 'e-9', at: 'now' })), /^event\.at: /);
  });
});

describe('Fact (siso.fact/1)', () => {
  test('parses facts with any field value, including null and false', () => {
    assert.deepEqual(value(parseFact(fact)), fact);
    assert.equal(value(parseFact({ ...fact, value: null })).value, null);
    assert.equal(value(parseFact({ ...fact, value: false })).value, false);
    assert.equal(value(parseFact({ ...fact, value: 0 })).value, 0);
  });

  test('refuses a missing value, a non-scalar value and an expiry at or before observation', () => {
    const noValue = Object.fromEntries(Object.entries(fact).filter(([k]) => k !== 'value'));
    assert.equal(error(parseFact(noValue)), 'fact.value: missing');
    assert.equal(error(parseFact({ ...fact, value: { a: 1 } })), 'fact.value: expected a string, finite number, boolean or null');
    assert.equal(error(parseFact({ ...fact, expiresAt: T0 })), 'fact.expiresAt: must be after observedAt');
    assert.equal(error(parseFact({ ...fact, expiresAt: '2026-12-15T05:59:59Z' })), 'fact.expiresAt: must be after observedAt');
    assert.equal(value(parseFact({ ...fact, expiresAt: '2026-12-15T06:00:00.001Z' })).expiresAt, '2026-12-15T06:00:00.001Z');
    assert.match(error(parseFact({ ...fact, expiresAt: 'never' })), /^fact\.expiresAt: /);
    assert.equal(error(parseFact({ ...fact, evidenceRef: '' })), 'fact.evidenceRef: expected a non-empty string');
    assert.equal(error(parseFact({ ...fact, claim: '\t' })), 'fact.claim: expected a non-empty string');
  });

  test('factHolds: from observedAt (inclusive) until expiresAt (exclusive), with time passed in', () => {
    const f = value(parseFact({ ...fact, expiresAt: T1 }));
    assert.equal(factHolds(f, instant('2026-12-15T05:59:59.999Z')), false);
    assert.equal(factHolds(f, instant(T0)), true);
    assert.equal(factHolds(f, instant('2026-12-15T07:00:00.249Z')), true);
    assert.equal(factHolds(f, instant(T1)), false);
    assert.equal(factHolds(value(parseFact(fact)), instant('2099-01-01T00:00:00Z')), true);
  });
});

describe('parseKernelJson and kernelDigest', () => {
  test('dispatches on schema through strict JSON', () => {
    assert.equal(value(parseKernelJson(JSON.stringify(pin))).schema, PIN_SCHEMA);
    assert.equal(value(parseKernelJson(JSON.stringify(receipt))).schema, RECEIPT_SCHEMA);
    assert.equal(value(parseKernelJson(JSON.stringify(event))).schema, EVENT_SCHEMA);
    assert.equal(value(parseKernelJson(JSON.stringify(fact))).schema, FACT_SCHEMA);
    assert.equal(error(parseKernelJson('{"schema":"siso.other/1"}')), 'kernel: unknown schema "siso.other/1"');
    assert.equal(error(parseKernelJson('[1]')), 'kernel: unknown schema undefined');
    assert.equal(parseKernelJson('{"schema":').ok, false);
    assert.equal(parseKernelJson(`{"a":1,"a":2,"schema":"${PIN_SCHEMA}"}`).ok, false);
  });

  test('the digest is the sha256 of canonical JSON: key order never changes it, any field does', () => {
    const a = value(parsePin(pin));
    const b = value(parsePin(Object.fromEntries(Object.entries(pin).toReversed())));
    assert.match(kernelDigest(a), /^[0-9a-f]{64}$/);
    assert.equal(kernelDigest(a), kernelDigest(b));
    assert.notEqual(kernelDigest(a), kernelDigest(value(parsePin({ ...pin, source: 'mirror' }))));
  });

  test('kernel.api.ts re-exports every runtime primitive and parser', () => {
    assert.deepEqual(VERDICTS, ['pass', 'fail', 'inconclusive']);
    assert.equal(kernelApi.PIN_SCHEMA, PIN_SCHEMA);
    assert.equal(kernelApi.parsePin, parsePin);
    assert.equal(kernelApi.receiptSigningPayload, receiptSigningPayload);
  });
});
