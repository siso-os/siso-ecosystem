import assert from 'node:assert/strict';
import { test } from 'node:test';
import { everyOrder } from './index.ts';

test('every answer to every question is given once, the later questions depending on the earlier ones', async () => {
  const seen: string[] = [];
  const orders = await everyOrder(async (pick) => {
    const first = pick(3);
    await Promise.resolve();
    seen.push(first === 1 ? `${first}${pick(2)}${pick(2)}` : `${first}`);
  });
  assert.deepEqual(seen, ['0', '100', '101', '110', '111', '2']);
  assert.equal(orders, 6);
  assert.equal(await everyOrder(async () => {}), 1, 'a world with no question has one order');
});

test('the one order in 1,024 that fails is found, and named', async () => {
  const world = async (pick: (n: number) => number): Promise<void> => {
    const path = Array.from({ length: 10 }, () => pick(2)).join('');
    if (path === '1011001110') throw new Error('torn');
  };
  await assert.rejects(everyOrder(world), (e: Error) => /order 719 \[1 0 1 1 0 0 1 1 1 0\] failed/.test(e.message) && /torn/.test(String(e.cause)));
});

test('a world that changes between runs, asks for nothing, or has too many orders is refused', async () => {
  let runs = 1;
  const why = (pattern: RegExp) => (e: Error) => pattern.test(String(e.cause));
  await assert.rejects(everyOrder(async (pick) => { pick(++runs); }), why(/choice 0 had 2 ways and now has 3/));
  await assert.rejects(everyOrder(async (pick) => { pick(0); }), why(/every order choices/));
  await assert.rejects(everyOrder(async (pick) => { pick(5); }, 4), /more than 4 orders/);
  assert.equal(await everyOrder(async (pick) => { pick(4); }, 4), 4);
});
