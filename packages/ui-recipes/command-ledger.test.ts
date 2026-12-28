import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalCommandFingerprint, commandLedger, createCommandLedger } from './index.ts';
import type { CommandAttempt, CommandInput } from './index.ts';

const input = { scope: 'one', command: 'save', version: 1, payload: { x: 1, y: [true, null] } };
const reordered = { ...input, payload: { y: [true, null], x: 1 } };
const failure = (status: number, code?: string) => Object.assign(new Error('Write failed'), { status, code });
const sendKey = ({ key }: CommandAttempt) => Promise.resolve(key);

test('fingerprints sort nested objects, escape keys and preserve array order and JSON types', () => {
  const fingerprint = canonicalCommandFingerprint;
  assert.equal(fingerprint([{ z: 1, a: { y: null, x: 'a' } }]), '[{"a":{"x":"a","y":null},"z":1}]');
  assert.notEqual(fingerprint({ 'a":1,"b': 2 }), fingerprint({ a: 1, b: 2 }));
  assert.notEqual(fingerprint([1, '1']), fingerprint(['1', 1]));
  for (const value of [NaN, Infinity, undefined, new Map(), { missing: undefined }]) assert.throws(() => fingerprint(value), TypeError);
});

test('a double click across mounts shares one send and a completed command gets a new key', async () => {
  let calls = 0;
  const mount = () => () => commandLedger.run(input, attempt => {
    calls++;
    return sendKey(attempt);
  });
  const first = mount()(), second = mount()();
  const attempt = commandLedger.peek(reordered);
  assert.equal(attempt?.state, 'pending');
  assert.equal(await first, await second);
  assert.equal(calls, 1);
  assert.equal(attempt?.state, 'succeeded');
  assert.equal(commandLedger.peek(input), undefined);
  assert.notEqual(await mount()(), attempt?.key);
});

test('network errors, server errors and access refusals keep the same key across retries and remounts', async () => {
  let minted = 0;
  const ledger = createCommandLedger<string>({ mint: () => String(++minted) });
  for (const status of [undefined, 500, 502, 503, 504, 401, 403]) {
    const error = status === undefined ? new Error('offline') : failure(status);
    await assert.rejects(ledger.run(input, () => { throw error; }), (e: unknown) => e === error);
    const expected = status === 401 || status === 403 ? 'auth-refused' : 'ambiguous';
    assert.equal(ledger.peek(reordered)?.state, expected);
    assert.equal(ledger.peek(reordered)?.key, '1');
  }
  assert.equal(await ledger.run(reordered, sendKey), '1');
  assert.equal(minted, 1);
});

test('changing scope, command, payload or version isolates a retry without disturbing the original', async () => {
  const ledger = createCommandLedger<string>();
  const fail = (data: CommandInput) => assert.rejects(ledger.run(data, () => Promise.reject(new Error('offline'))));
  await fail(input);
  const original = ledger.peek(input)?.key;
  const variants = [{ ...input, scope: 'two' }, { ...input, command: 'add' }, { ...input, payload: {} }, { ...input, version: 2 }];
  for (const variant of variants) await fail(variant);
  assert.equal(new Set([input, ...variants].map(data => ledger.peek(data)?.key)).size, 5);
  assert.equal(await ledger.run(input, sendKey), original);
});

test('only a definitive rejection releases a failed command, with optional 409 code selection', async () => {
  for (const status of [400, 404, 409, 422]) {
    const ledger = createCommandLedger();
    const failed = ledger.run(input, () => Promise.reject(failure(status)));
    const attempt = ledger.peek(input);
    await assert.rejects(failed, { status });
    assert.equal(attempt?.state, 'definitive-rejected');
    assert.equal(ledger.peek(input), undefined);
    assert.notEqual(await ledger.run(input, sendKey), attempt?.key);
  }
  const ledger = createCommandLedger({ definitiveConflictCodes: ['a'] });
  for (const code of ['b', undefined, 'a']) {
    await assert.rejects(ledger.run(input, () => Promise.reject(failure(409, code))), { status: 409 });
    assert.equal(ledger.peek(input)?.state, code === 'a' ? undefined : 'ambiguous');
  }
});
