import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildLedger, classify, countByStatus, looksLikeStub, runParity, verifyLedger } from './feature-parity-gate.ts';
import type { Capability, LedgerRow, RewriteObservation } from './feature-parity-gate.ts';
import { codes } from './test-util.ts';

const incumbent: Capability[] = [
  { kind: 'route', id: 'GET /v1/invoices' },
  { kind: 'route', id: 'POST /v1/invoices' },
  { kind: 'job', id: 'payout-poller' },
  { kind: 'screen', id: 'earnings' },
];

function seen(c: Capability, over: Partial<Omit<RewriteObservation, 'kind' | 'id'>> = {}): RewriteObservation {
  return { kind: c.kind, id: c.id, implemented: true, reachable: true, stub: false, ...over };
}

describe('feature-parity-gate', () => {
  test('classify maps observations to the five statuses', () => {
    const c = { kind: 'route', id: 'x' };
    assert.equal(classify(undefined), 'MISSING');
    assert.equal(classify(seen(c, { implemented: false })), 'MISSING');
    assert.equal(classify(seen(c, { stub: true })), 'STUB_503');
    assert.equal(classify(seen(c, { reachable: false })), 'METAL_BUILT_UNWIRED');
    assert.equal(classify(seen(c)), 'WIRED_REAL');
  });

  test('stub heuristic catches 503s, not-implemented and NO_* ports, not real handlers', () => {
    assert.equal(looksLikeStub('return res.status(503).json({})'), true);
    assert.equal(looksLikeStub("return { status: 501 }"), true);
    assert.equal(looksLikeStub("throw new Error('TODO wire later')"), true);
    assert.equal(looksLikeStub("reply('not implemented')"), true);
    assert.equal(looksLikeStub('const port = NO_MAIL;'), true);
    assert.equal(looksLikeStub('return res.status(200).json(await db.invoices())'), false);
  });

  test('passes when every incumbent capability is WIRED_REAL', () => {
    const ledger = buildLedger(incumbent, incumbent.map((c) => seen(c)));
    const r = verifyLedger(incumbent, ledger, { minimumPerKind: { route: 2 } });
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), []);
    assert.equal(r.stats['WIRED_REAL'], 4);
  });

  test('fails closed on MISSING, STUB_503 and METAL_BUILT_UNWIRED (planted faults)', () => {
    const [a, b, c] = incumbent;
    assert.ok(a !== undefined && b !== undefined && c !== undefined);
    const ledger = buildLedger(incumbent, [seen(a, { stub: true }), seen(b, { reachable: false }), seen(c, { implemented: false })]);
    const r = verifyLedger(incumbent, ledger);
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['METAL_BUILT_UNWIRED', 'MISSING', 'MISSING', 'STUB_503']);
    assert.deepEqual(countByStatus(ledger), { WIRED_REAL: 0, METAL_BUILT_UNWIRED: 1, STUB_503: 1, MISSING: 2, RETIRED: 0 });
  });

  test('an empty or shrunken harvest cannot report a clean 0/0', () => {
    assert.deepEqual(codes(verifyLedger([], [])), ['VACUOUS_HARVEST']);
    const r = verifyLedger(incumbent, buildLedger(incumbent, incumbent.map((c) => seen(c))), { minimumPerKind: { route: 600 } });
    assert.deepEqual(codes(r), ['HARVEST_BELOW_FLOOR']);
  });

  test('a hand-edited ledger with gaps, duplicates and phantoms is refused', () => {
    const rows: LedgerRow[] = [
      { kind: 'route', id: 'GET /v1/invoices', status: 'WIRED_REAL' },
      { kind: 'route', id: 'GET /v1/invoices', status: 'WIRED_REAL' },
      { kind: 'job', id: 'payout-poller', status: 'WIRED_REAL' },
      { kind: 'screen', id: 'earnings', status: 'WIRED_REAL' },
      { kind: 'route', id: 'GET /v1/ghost', status: 'WIRED_REAL' },
    ];
    const r = verifyLedger(incumbent, rows);
    assert.deepEqual(codes(r), ['LEDGER_DUPLICATE', 'LEDGER_GAP', 'LEDGER_PHANTOM']);
    assert.equal(r.findings.find((f) => f.code === 'LEDGER_PHANTOM')?.severity, 'soft');
  });

  test('RETIRED needs a written reason', () => {
    const base = incumbent.map((c): LedgerRow => ({ kind: c.kind, id: c.id, status: 'WIRED_REAL' }));
    const retiredOk: LedgerRow[] = base.map((r) => (
      r.id === 'earnings' ? { kind: r.kind, id: r.id, status: 'RETIRED', retiredReason: 'screen merged into dashboard v2' } : r
    ));
    assert.equal(verifyLedger(incumbent, retiredOk).ok, true);
    const retiredBare: LedgerRow[] = base.map((r) => (r.id === 'earnings' ? { kind: r.kind, id: r.id, status: 'RETIRED' } : r));
    assert.deepEqual(codes(verifyLedger(incumbent, retiredBare)), ['RETIRED_NO_REASON']);
  });

  test('runParity harvests through the contract and verifies in one call', () => {
    const { ledger, report } = runParity(
      { side: 'incumbent', harvest: () => incumbent },
      (caps) => caps.filter((c) => c.kind !== 'job').map((c) => seen(c)),
    );
    assert.equal(ledger.length, 4);
    assert.deepEqual(codes(report), ['MISSING']);
  });
});
