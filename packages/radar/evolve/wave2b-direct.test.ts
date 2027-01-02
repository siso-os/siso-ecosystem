import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseJson } from '../../contract/contract.api.ts';
import { buildDbMerkle, ddminShrink, diffDbMerkle } from '../../deploy/shadow/equiv/index.ts';
import { runVaccineSuite } from '../../scar-promote/vaccines/index.ts';
import { evaluateCostLedger } from '../../scar-promote/flywheel/index.ts';
import { evaluateEvolutionCandidate, selectBestCandidate } from './index.ts';

test('equiv: Merkle diff normalizes alpha-UUIDs & timestamps, flags real drift; ddmin shrinks 40->2 steps', () => {
  const left = buildDbMerkle({
    orders: [
      { id: '11111111-1111-4111-8111-111111111111', total_cents: 500, created_at: '2026-01-01T00:00:00Z' },
    ],
  });
  const rightSame = buildDbMerkle({
    orders: [
      { id: '99999999-9999-4999-8999-999999999999', total_cents: 500, created_at: '2026-12-10T12:00:00Z' },
    ],
  });
  assert.equal(diffDbMerkle(left, rightSame).equal, true);

  const rightDiff = buildDbMerkle({
    orders: [
      { id: '99999999-9999-4999-8999-999999999999', total_cents: 501, created_at: '2026-12-10T12:00:00Z' },
    ],
  });
  const d = diffDbMerkle(left, rightDiff);
  assert.equal(d.equal, false);
  assert.deepEqual(d.changedTables, ['orders']);

  // ddmin shrink: 40-step trace where only [auth, double-charge] triggers failure
  const trace = Array.from({ length: 40 }, (_, i) => (i === 5 ? 'auth' : i === 31 ? 'double-charge' : `noop-${i}`));
  const shrunk = ddminShrink(trace, (cand) => cand.includes('auth') && cand.includes('double-charge'));
  assert.deepEqual(shrunk.minimal, ['auth', 'double-charge']);
  assert.ok(shrunk.probes < 80, `too many probes: ${shrunk.probes}`);
});

test('vaccines: refuses a toothless vaccine whose broken fixture passes, catches real regressions', () => {
  const sample = parseJson(readFileSync(new URL('./fixtures/broken-money.json', import.meta.url), 'utf8')) as {
    readonly brokenUnits: number;
    readonly badTargetUnits: number;
    readonly fixedUnits: number;
  };
  const realVaccine = {
    id: 'VAC-FLOAT-MONEY',
    scarOrigin: 'drill-cafe-v1',
    invariant: 'integer minor units only',
    brokenFixture: { units: sample.brokenUnits },
    fixedFixture: { units: sample.fixedUnits },
    check: (s: { units: number }) => ({ ok: Number.isInteger(s.units), detail: 'non-integer minor units' }),
  };
  const toothlessVaccine = {
    id: 'VAC-TOOTHLESS',
    scarOrigin: 'bad-author',
    invariant: 'always green theater',
    brokenFixture: { units: sample.brokenUnits },
    fixedFixture: { units: sample.fixedUnits },
    check: () => ({ ok: true }),
  };

  const goodRun = runVaccineSuite([realVaccine], { units: 4200 });
  assert.equal(goodRun.ok, true);
  const badTarget = runVaccineSuite([realVaccine], { units: sample.badTargetUnits });
  assert.equal(badTarget.ok, false);
  const caughtTheater = runVaccineSuite([toothlessVaccine], { units: 4200 });
  assert.equal(caughtTheater.ok, false);
  assert.equal(caughtTheater.selfTestsPassed, 0);
});

test('cost-ledger: enforces integer cents, tracks shadow spread & utilization, trips per-client cap', () => {
  const report = evaluateCostLedger(
    [
      {
        clientSlug: 'drill-cafe',
        route: 'flat-seat-opus',
        cashCents: 0,
        shadowListCents: 4500,
        acceptedChanges: 15,
        slotCapacityUnits: 1000,
        slotUsedUnits: 250,
      },
      {
        clientSlug: 'drill-cafe',
        route: 'qwen4-bulk',
        cashCents: 120,
        shadowListCents: 120,
        acceptedChanges: 5,
        slotCapacityUnits: 1000,
        slotUsedUnits: 500,
      },
    ],
    { 'drill-cafe': 4000 },
  );
  assert.equal(report.totalCashCents, 120);
  assert.equal(report.totalShadowListCents, 4620);
  assert.equal(report.clients[0]?.flatSeatSpreadCents, 4500);
  assert.equal(report.clients[0]?.utilizationPct, 37.5);
  assert.equal(report.anyCapExceeded, true);
  const badSample = parseJson(readFileSync(new URL('./fixtures/broken-money.json', import.meta.url), 'utf8')) as { readonly brokenUnits: number };
  assert.throws(
    () =>
      evaluateCostLedger([
        {
          clientSlug: 'bad',
          route: 'x',
          cashCents: badSample.brokenUnits,
          shadowListCents: 12,
          acceptedChanges: 1,
          slotCapacityUnits: 1,
          slotUsedUnits: 1,
        },
      ]),
    /NON_INTEGER_CENTS/,
  );
});

test('evolve: k-monotone deflation admits leaner/stronger candidates and rejects bloat or regressions', () => {
  const base = { id: 'base', passRate: 1.0, mutantKills: 129, lines: 500, latencyMs: 1000 };
  const leaner = { id: 'leaner', passRate: 1.0, mutantKills: 129, lines: 420, latencyMs: 990 };
  const bloated = { id: 'bloated', passRate: 1.0, mutantKills: 129, lines: 540, latencyMs: 800 };
  const regressed = { id: 'regressed', passRate: 1.0, mutantKills: 128, lines: 300, latencyMs: 500 };

  assert.equal(evaluateEvolutionCandidate(base, leaner).admitted, true);
  assert.equal(evaluateEvolutionCandidate(base, bloated).admitted, false);
  assert.equal(evaluateEvolutionCandidate(base, regressed).admitted, false);
  assert.equal(selectBestCandidate(base, [bloated, regressed, leaner])?.candidateId, 'leaner');
});
