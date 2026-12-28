import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_HEALTHY_PROD_STATE, PROD_SCAR_VACCINES } from './prod-scars.ts';
import { runVaccineSuite } from './vaccine.ts';

test('PROD_SCAR_VACCINES ships at least 10 distinct vaccines with complete broken/fixed fixtures', () => {
  assert.ok(PROD_SCAR_VACCINES.length >= 10, `expected >= 10 prod vaccines, got ${PROD_SCAR_VACCINES.length}`);
  assert.equal(new Set(PROD_SCAR_VACCINES.map((v) => v.id)).size, PROD_SCAR_VACCINES.length);
  assert.equal(new Set(PROD_SCAR_VACCINES.map((v) => v.scarOrigin)).size, PROD_SCAR_VACCINES.length);

  for (const v of PROD_SCAR_VACCINES) {
    assert.ok(v.invariant.trim().length > 0);
    assert.deepEqual(Object.keys(v.brokenFixture).toSorted(), Object.keys(DEFAULT_HEALTHY_PROD_STATE).toSorted());
    assert.deepEqual(v.fixedFixture, DEFAULT_HEALTHY_PROD_STATE);
    // Individual vaccine must kill its own broken fixture and pass its own fixed fixture.
    assert.equal(v.check(v.brokenFixture).ok, false, `${v.id} failed to kill brokenFixture`);
    assert.equal(v.check(v.fixedFixture).ok, true, `${v.id} failed to pass fixedFixture`);
  }
});

test('runVaccineSuite kills 100% broken fixtures and passes 100% fixed fixtures', () => {
  const healthy = runVaccineSuite(PROD_SCAR_VACCINES, DEFAULT_HEALTHY_PROD_STATE);
  assert.equal(healthy.total, PROD_SCAR_VACCINES.length);
  assert.equal(healthy.selfTestsPassed, PROD_SCAR_VACCINES.length);
  assert.equal(healthy.targetPassed, PROD_SCAR_VACCINES.length);
  assert.equal(healthy.ok, true);

  for (const v of PROD_SCAR_VACCINES) {
    const failed = runVaccineSuite(PROD_SCAR_VACCINES, v.brokenFixture);
    assert.equal(failed.ok, false, `${v.id} brokenFixture unexpectedly passed suite`);
    assert.deepEqual(
      failed.rows.filter((r) => !r.targetPassed).map((r) => r.id),
      [v.id],
      `${v.id} brokenFixture should fail exactly ${v.id}`,
    );
  }
});

test('replay ledger vaccine catches both non-503 status and dropped live replay checks independently', () => {
  const wrongStatus = runVaccineSuite(PROD_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_PROD_STATE,
    fullReplayLedgerStatus: 429,
  });
  assert.equal(wrongStatus.ok, false);
  assert.equal(wrongStatus.rows.find((r) => r.id === 'VAC-PROD-REPLAY-LEDGER-BOUNDED')?.targetPassed, false);

  const missedReplay = runVaccineSuite(PROD_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_PROD_STATE,
    fullReplayLedgerStatus: 503,
    fullLedgerRejectsLiveReplay: false,
  });
  assert.equal(missedReplay.ok, false);
  assert.equal(missedReplay.rows.find((r) => r.id === 'VAC-PROD-REPLAY-LEDGER-BOUNDED')?.targetPassed, false);
});
