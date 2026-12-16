import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ledgerOf, probeKey, type Inventory, type LedgerKind, type ProbeResult } from '../feature-parity.ts';

const INCUMBENT: Inventory = { routes: ['GET /a', 'POST /b', 'GET /c'], jobs: ['nightly'], screens: ['home'] };
const KINDS: readonly (readonly [LedgerKind, keyof Inventory])[] = [['route', 'routes'], ['job', 'jobs'], ['screen', 'screens']];
const allOk = (inv: Inventory): Record<string, ProbeResult> => {
  const out: Record<string, ProbeResult> = {};
  for (const [kind, field] of KINDS) for (const id of inv[field]) out[probeKey(kind, id)] = { status: 'OK_2XX' };
  return out;
};
const run = (probes: Record<string, ProbeResult>, rewrite: Inventory = INCUMBENT) => ledgerOf(INCUMBENT, rewrite, probes);

test('full parity: every incumbent item observed OK_2XX is ok with a ratio of exactly 1', () => {
  const r = run(allOk(INCUMBENT));
  assert.equal(r.ok, true);
  assert.equal(r.realParityRatio, 1);
  assert.equal(r.total, 5);
  assert.deepEqual(r.findings, []);
});

test('planted fault: a route missing from the rewrite inventory is MISSING and red', () => {
  const r = run(allOk(INCUMBENT), { ...INCUMBENT, routes: ['GET /a', 'POST /b'] });
  assert.equal(r.ok, false);
  assert.equal(r.counts.MISSING, 1);
  assert.match(r.findings.join('\n'), /route GET \/c: MISSING/);
  assert.equal(r.realParityRatio, 4 / 5);
});

test('planted fault: a route the rewrite declares but never probed is MISSING (declared is not observed)', () => {
  const probes = allOk(INCUMBENT);
  delete probes[probeKey('job', 'nightly')];
  const r = run(probes);
  assert.equal(r.ok, false);
  assert.match(r.findings.join('\n'), /job nightly: MISSING/);
});

test('planted fault: a 503 stub and an empty 200 are not real parity', () => {
  const stub = run({ ...allOk(INCUMBENT), [probeKey('route', 'POST /b')]: { status: 'STUB_503' } });
  assert.equal(stub.ok, false);
  assert.equal(stub.counts.STUB_503, 1);
  const vacuous = run({ ...allOk(INCUMBENT), [probeKey('screen', 'home')]: { status: 'VACUOUS_200' } });
  assert.equal(vacuous.ok, false);
  assert.match(vacuous.findings.join('\n'), /screen home: VACUOUS_200/);
});

test('the 30% rewrite: seven of ten routes stubbed gives a ratio of 0.3 and never passes', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `GET /r${i}`);
  const inv: Inventory = { routes: ids, jobs: [], screens: [] };
  const probes: Record<string, ProbeResult> = {};
  for (const [i, id] of ids.entries()) probes[probeKey('route', id)] = { status: i < 3 ? 'OK_2XX' : 'STUB_503' };
  const r = ledgerOf(inv, inv, probes);
  assert.equal(r.ok, false);
  assert.equal(r.real, 3);
  assert.equal(r.realParityRatio, 0.3);
});

test('planted fault: a probe claiming OK for an item the rewrite never declared is MISSING', () => {
  const r = run(allOk(INCUMBENT), { ...INCUMBENT, screens: [] });
  assert.equal(r.ok, false);
  assert.match(r.findings.join('\n'), /screen home: MISSING/);
});

test('retirement: a reason of 10 or more chars leaves the denominator; a short, absent or blank one is red', () => {
  const retire = (why: string | undefined): ReturnType<typeof run> =>
    run({ ...allOk(INCUMBENT), [probeKey('route', 'GET /c')]: { status: 'INTENTIONALLY_RETIRED', ...(why === undefined ? {} : { why }) } });
  const good = retire('replaced by the batch endpoint, signed off in review');
  assert.equal(good.ok, true);
  assert.equal(good.retired, 1);
  assert.equal(good.realParityRatio, 1);
  assert.equal(retire('too short').ok, false);
  assert.equal(retire('         x         ').ok, false);
  assert.equal(retire(undefined).ok, false);
  assert.equal(retire('exactly 10').ok, true);
  assert.match(retire('nope').findings.join('\n'), /retired without a reason of >= 10 chars/);
});

test('fails closed: an empty incumbent and an everything-retired ledger never pass', () => {
  const empty: Inventory = { routes: [], jobs: [], screens: [] };
  const r = ledgerOf(empty, empty, {});
  assert.equal(r.ok, false);
  assert.equal(r.realParityRatio, 0);
  const inv: Inventory = { routes: ['GET /x'], jobs: [], screens: [] };
  const allRetired = ledgerOf(inv, empty, { [probeKey('route', 'GET /x')]: { status: 'INTENTIONALLY_RETIRED', why: 'the whole feature was dropped' } });
  assert.equal(allRetired.ok, false);
  assert.match(allRetired.findings.join('\n'), /nothing proves parity/);
});

test('duplicate incumbent ids count once', () => {
  const dup: Inventory = { routes: ['GET /a', 'GET /a'], jobs: [], screens: [] };
  assert.equal(ledgerOf(dup, dup, allOk(dup)).total, 1);
});
