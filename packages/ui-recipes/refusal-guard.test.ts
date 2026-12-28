import assert from 'node:assert/strict';
import test from 'node:test';
import { httpStatusOf, isAccessRefusal, isReadRefusal, settleAllPreservingRefusal } from './index.ts';

const failure = (status: number) => Object.assign(new Error('Read failed'), { status });
const closed = { failClosedOn503: true };

test('only integer HTTP status values count, and only 401 and 403 deny access', () => {
  for (const error of [null, undefined, 401, '403', {}, { status: '401' }, { status: 403.1 }, { status: 99 }, { status: 600 }]) {
    assert.equal(httpStatusOf(error), undefined);
    assert.equal(isReadRefusal(error, closed), false);
  }
  for (const status of [400, 401, 403, 404, 500, 502, 503, 504]) {
    const denied = status === 401 || status === 403;
    assert.equal(httpStatusOf({ status }), status);
    assert.equal(isAccessRefusal({ status }), denied);
    assert.equal(isReadRefusal({ status }), denied);
    assert.equal(isReadRefusal({ status }, closed), denied || status === 503);
  }
});

test('a fast 500 cannot mask a slower 403, and a final read still runs to completion', async () => {
  const denied = failure(403);
  let finished = false;
  const slow = Promise.resolve().then(() => { throw denied; });
  const last = Promise.allSettled([slow]).then(() => { finished = true; return 1; });
  await assert.rejects(settleAllPreservingRefusal([Promise.reject(failure(500)), slow, last]), (e: unknown) => e === denied);
  assert.ok(finished);
});

test('503 takes precedence only on request, and never over access refusals', async () => {
  const first = failure(502), unavailable = failure(503), denied = failure(401);
  const reads = () => [Promise.reject(first), Promise.reject(unavailable)];
  await assert.rejects(settleAllPreservingRefusal(reads()), (e: unknown) => e === first);
  await assert.rejects(settleAllPreservingRefusal(reads(), closed), (e: unknown) => e === unavailable);
  const later = Promise.resolve().then(() => { throw denied; });
  await assert.rejects(settleAllPreservingRefusal([...reads(), later, Promise.reject(failure(403))], closed), (e: unknown) => e === denied);
});

test('preserves tuple types, input order, empty batches and the first ordinary error', async () => {
  const pair: readonly [number, string] = await settleAllPreservingRefusal([Promise.resolve(1), Promise.resolve('two')] as const);
  assert.deepEqual(pair, [1, 'two']);
  assert.deepEqual(await settleAllPreservingRefusal([]), []);
  const first = new Error('offline');
  await assert.rejects(settleAllPreservingRefusal([Promise.reject(first), Promise.reject(failure(500))]), (e: unknown) => e === first);
});
