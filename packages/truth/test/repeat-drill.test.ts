import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { mapBounded } from '../../contract/contract.api.ts';
import { isKeeper, repeatDrill } from '../repeat-drill.ts';
import type { Keeper } from '../repeat-drill.ts';

const ROOT = join(import.meta.dirname, '../../..');
const { default: SITE } = await import(new URL('../fixtures/repeat-site/drill.mjs', import.meta.url).href) as { readonly default: unknown };
/** The sample program with one mistake in it. */
function sample(fault: string): Keeper {
  assert.ok(isKeeper(SITE));
  return { ...SITE, settings: ({ port }) => ({ PORT: port, FAULT: fault }) };
}
const wrong = async (keeper: Keeper): Promise<Record<string, unknown>> =>
  Object.fromEntries((await repeatDrill(keeper, ROOT)).results.filter((r) => !r.ok).map((r) => [r.name, r.got]));

const LOST = 'it answers 201, all is well, and nothing was kept: that is the answer to the first request';
const MISTAKES: Record<string, Record<string, unknown>> = {
  '': {},
  'no-number': { 'sent again': '2 are kept', 'at the same moment': '10 are kept' },
  races: { 'at the same moment': '10 are kept' },
  'old-answer': { 'something else': LOST },
  'one-for-all': { 'something else': LOST, 'somebody else': 'the second one gets the answer of the first' },
  'other-answer': { 'sent again': 'the second answer is another one: 200' },
  shuts: { 'something else': 'refused, and with a number of its own as well: 429' },
  full: { 'kept once': 'it answers 507, and it is there 1 times' },
};

test('a program that takes each request once passes, and each mistake is found by the case made for it', async () => {
  const found = await mapBounded(Object.keys(MISTAKES), 3, async (fault) => [fault, await wrong(sample(fault))] as const);
  assert.deepEqual(Object.fromEntries(found), MISTAKES);
});

test('one that keeps the second request as well, whatever its number, loses nothing and is right', async () => {
  const keeper = sample('no-number'), { results } = await repeatDrill(keeper, ROOT);
  assert.equal(results.find((r) => r.name === 'something else')?.ok, true);
});

test('what is wrong comes with what was asked, and with what the program has to do', async () => {
  const all = await mapBounded(['full', 'no-number', 'one-for-all'], 3, async (f) => (await repeatDrill(sample(f), ROOT)).results.filter((r) => !r.ok));
  const told = new Map(all.flat().map((r) => [r.name, r.mend]));
  assert.deepEqual([...told.keys()].toSorted(), ['at the same moment', 'kept once', 'sent again', 'somebody else', 'something else']);
  assert.equal(new Set([...told.values()].filter((m) => m !== undefined && / /.test(m))).size, 5, 'each has an answer of its own');
  assert.ok(all.flat().every((r) => r.asked?.some((a) => a.startsWith('POST /orders '))), JSON.stringify(all));
});
