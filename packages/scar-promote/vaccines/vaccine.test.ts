// Standalone: `siso adopt --add vaccines` ships this file into client repos, so it imports only vaccine.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runVaccineSuite, type ScarVaccine } from './vaccine.ts';

interface Stock { readonly onHand: number }
const noNegativeStock: ScarVaccine<Stock> = {
  id: 'no-negative-stock',
  scarOrigin: 'planted example',
  invariant: 'stock never goes below zero',
  brokenFixture: { onHand: -1 },
  fixedFixture: { onHand: 0 },
  check: (s) => (s.onHand >= 0 ? { ok: true } : { ok: false, detail: `stock is ${s.onHand}` }),
};

test('a healthy target passes and a broken one is red with its reason', () => {
  assert.equal(runVaccineSuite([noNegativeStock], { onHand: 3 }).ok, true);
  const bad = runVaccineSuite([noNegativeStock], { onHand: -2 });
  assert.equal(bad.ok, false);
  assert.equal(bad.rows[0]?.detail, 'stock is -2');
});

test('a vaccine that cannot fail is refused even when the target is healthy', () => {
  const toothless = runVaccineSuite([{ ...noNegativeStock, check: () => ({ ok: true }) }], { onHand: 3 });
  assert.equal(toothless.ok, false);
  assert.match(toothless.rows[0]?.detail ?? '', /VACCINE_SELF_TEST_FAILED/);
});

test('an empty suite is never green', () => {
  const empty = runVaccineSuite([], { onHand: 3 });
  assert.equal(empty.total, 0);
  assert.equal(empty.ok, false);
});
