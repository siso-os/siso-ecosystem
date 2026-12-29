// The incident packet: planted secrets and personal data go in, none comes out, and what helps to debug survives.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIncidentPacket, redactIncidentText, type IncidentInput } from './incident-packet.ts';

const COMMIT = 'a1b2c3d4'.repeat(5);
const BASE: IncidentInput = {
  id: 'inc-42', service: 'checkout', severity: 'critical', startedAtMs: Date.UTC(2030, 0, 2), summary: 'p95 at 2300 ms, 14.4x burn', release: COMMIT,
};
// Built at run time, so no file here holds a credential shape.
const TOKEN = ['gh', 'p_', 'aB3dE6gH9'.repeat(4)].join('');

test('a clean incident passes through whole', () => {
  assert.deepEqual(buildIncidentPacket({ ...BASE, evidence: ['GET /cart 503 in 30001 ms'] }), {
    schema: 'siso.incident-packet/1', id: 'inc-42', service: 'checkout', severity: 'critical', startedAt: '2030-01-02T00:00:00.000Z',
    summary: 'p95 at 2300 ms, 14.4x burn', release: COMMIT, evidence: ['GET /cart 503 in 30001 ms'], omitted: { evidence: 0, fields: 0 },
  });
});

test('secrets, links and personal data are scrubbed, wherever they sit', () => {
  const planted: readonly (readonly [text: string, secret: string])[] = [
    [`pushed with ${TOKEN}`, TOKEN],
    ['Authorization: Bearer abcdef1234567890', 'abcdef1234567890'],
    ['db_password=hunter2 retry', 'hunter2'],
    ['{"api_key": "short-one"}', 'short-one'],
    ['see https://user:pw@example.test/reset?t=1', 'example.test'],
    ['postgres://app:pw@db.example.test/x', 'app:pw'],
    ['mail ada@example.test now', 'ada@'],
    ['from 198.51.100.7 port 9', '198.51.100.7'],
    ['from 2001:db8::7 port 9', '2001:db8'],
    [`call ${['+44', '20', '7946', '0958'].join(' ')}`, '7946'],
    ['call 020 7946 0958', '7946'],
    [`blob ${'Zx9_'.repeat(12)}`, 'Zx9_'],
  ];
  for (const [text, secret] of planted) {
    const packet = JSON.stringify(buildIncidentPacket({ ...BASE, summary: text, evidence: [text] }));
    assert.ok(!packet.includes(secret), `${secret} survived in ${packet}`);
  }
});

test('an id that carries a secret is dropped whole', () => {
  const packet = buildIncidentPacket({ ...BASE, id: TOKEN, service: 'ada@example.test', release: 'v1 https://example.test' });
  assert.deepEqual([packet.id, packet.service, packet.release], ['[redacted]', '[redacted]', '[redacted]']);
});

test('an unlisted field is counted, never copied', () => {
  const packet = buildIncidentPacket(Object.assign({ ...BASE }, { customer: 'Ada', env: { KEY: 'v' } }));
  assert.equal(packet.omitted.fields, 2);
  assert.ok(!JSON.stringify(packet).includes('Ada'));
});

test('size is bounded, and a secret cut in half by the limit does not slip out', () => {
  const packet = buildIncidentPacket({ ...BASE, evidence: Array.from({ length: 25 }, () => 'x y '.repeat(900)) });
  assert.equal(packet.evidence.length, 20);
  assert.equal(packet.omitted.evidence, 5);
  assert.ok(packet.evidence.every((line) => line.length <= 500));
  assert.equal(redactIncidentText(`${' '.repeat(7990)}${TOKEN}`), '');
});
