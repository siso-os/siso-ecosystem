import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { runVaccineSuite } from './index.ts';
import { multistreamVaccines, type MultistreamEvidence } from './multistream-gate.ts';

const fixture = multistreamVaccines[0]?.fixedFixture;
if (!fixture) throw new Error('Missing multistream controls');
const sample: MultistreamEvidence = fixture;
const ids = { launch: '021', traffic: '022', identity: '023', cutoff: '024', mutation: '025', soak: '026' } as const;
function check<K extends keyof MultistreamEvidence>(key: K, patch: Partial<MultistreamEvidence[K]>, pass = false): void {
  const target = { ...sample, [key]: { ...sample[key], ...patch } };
  const report = runVaccineSuite(multistreamVaccines, target);
  assert.equal(report.selfTestsPassed, 6);
  assert.deepEqual(report.rows.filter(r => !r.targetPassed).map(r => r.id), pass ? [] : ['VAC-STREAM-' + ids[key]], JSON.stringify(patch));
}

test('the public package exposes all six controls and the fast scar registry binds their tests', async () => {
  const door = await import('@siso/ecosystem/deploy');
  const report = door.runMultistreamGate(sample);
  assert.equal(report.ok, true);
  assert.deepEqual(report.rows.map(r => r.id), Object.values(ids).map(n => 'VAC-STREAM-' + n));
  const ledger = parseJson(readFileSync(new URL('../../SCARS.json', import.meta.url), 'utf8'));
  assert.ok(isRecord(ledger) && Array.isArray(ledger['scars']));
  const scars = ledger['scars'].filter(isRecord);
  for (const v of multistreamVaccines) {
    const rows = scars.filter(s => s['id'] === v.scarOrigin);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.['title'], v.invariant);
    assert.equal(rows[0]?.['fast'], true);
    assert.equal(rows[0]?.['machineGuard'], 'packages/vaccines/multistream-gate.test.ts');
    const broken = door.runMultistreamGate(v.brokenFixture);
    assert.deepEqual(broken.rows.filter(r => !r.targetPassed).map(r => r.id), [v.id]);
  }
});

test('one inherited SSH fd, a memory-backed spool or a missing cleanup path fails', () => {
  const l = sample.launch;
  for (let fd = 3; fd <= 9; fd++) check('launch', { closedBeforeSetsid: l.closedBeforeSetsid.filter(n => n !== fd) });
  for (const signal of ['EXIT', 'INT', 'TERM']) check('launch', { cleanup: l.cleanup.filter(s => s !== signal) });
  check('launch', { spoolBacking: 'tmpfs' });
  check('launch', { spoolBacking: 'unknown' });
});

test('the pre-action request shares the cadence and cannot race an outstanding poll', () => {
  const [a, b, c] = sample.traffic.reads;
  assert.ok(a && b && c);
  const reads = sample.traffic.reads;
  check('traffic', { reads: [] });
  check('traffic', { reads: [a] });
  check('traffic', { reads: [b] });
  check('traffic', { activeFrom: 11 });
  check('traffic', { idleFrom: 32 });
  check('traffic', { cadence: 0 });
  check('traffic', { reads: [a, { ...b, via: 'direct' }, c] });
  check('traffic', { reads: [a, { ...b, reader: 'other' }, c] });
  check('traffic', { reads: [a, { ...b, start: 19 }, c] });
  check('traffic', { reads: [{ ...a, finish: 21 }, b, c] });
  check('traffic', { reads: [{ ...a, finish: 20 }, b, c] }, true);
  check('traffic', { reads: [a, { ...b, finish: 19 }, c] });
  check('traffic', { reads: reads.toReversed() }, true);
});

test('host limits and Retry-After span rooms but never unrelated hosts', () => {
  const [a, b, c] = sample.traffic.reads;
  assert.ok(a && b && c);
  check('traffic', { reads: [a, b, { ...c, start: 31 }] });
  check('traffic', { reads: [a, b, { ...c, host: 'two', start: 21 }] }, true);
  check('traffic', { reads: [a, b, { ...c, start: 21 }] });
  check('traffic', { hostLimit: 3, reads: [a, b, { ...c, start: 22 }] });
  check('traffic', { hostLimit: 3, reads: [a, b, { ...c, start: 21 }] }, true);
  check('traffic', { reads: [a, b, { ...c, start: 21 }, { ...c, room: 'c', start: 31 }], window: 1 });
  check('traffic', { window: 22 }, true);
  check('traffic', { window: 23 });
  check('traffic', { hostLimit: 1 });
  check('traffic', { hostLimit: 0 });
  check('traffic', { window: 0 });
  check('traffic', { reads: [a, { ...b, retryAfter: -1 }, c] });
});

test('guest and expired metadata never prove login, downgrade a jar or replace a newer live revision', () => {
  const member = { name: 'member', expires: 11 };
  check('identity', { signedIn: true });
  check('identity', { saved: true });
  check('identity', { loginOnly: [] });
  check('identity', { cookies: [], saved: true });
  check('identity', { saved: true, jarSignedIn: false }, true);
  check('identity', { signedIn: true, cookies: [{ ...member, expires: 10 }] });
  check('identity', { signedIn: true, saved: true, cookies: [...sample.identity.cookies, member] }, true);
  check('identity', { hydrated: true });
  check('identity', { hydrated: true, jarRevision: 3 }, true);
  check('identity', { hydrated: true, jarRevision: 4 }, true);
});

test('acknowledgement for a different tab, late admission proof or any missing containment step fails', () => {
  check('cutoff', { acknowledgedFor: 'b/tab' });
  check('cutoff', { acknowledgedFor: '', target: '' });
  check('cutoff', { verifiedAt: 2 });
  for (const key of ['normal', 'stuckTab', 'frozenController'] as const) {
    const events = sample.cutoff[key];
    check('cutoff', { [key]: events.toReversed() });
    for (const event of events) check('cutoff', { [key]: events.filter(e => e !== event) });
  }
});

test('a delayed reply to a mid-action read cannot supply proof', () => {
  check('mutation', { since: 9 });
  check('mutation', { readStarted: 9 });
  check('mutation', { since: 11 });
  check('mutation', { since: 11, readStarted: 12 }, true);
  check('mutation', { returnedAt: Number.NaN });
});

test('an absent JSONB key preserves the re-armed deadline while an explicit heartbeat can advance it', () => {
  check('mutation', { storedUntil: 0 });
  check('mutation', { patch: { testUntil: -1 }, storedUntil: -1 });
  check('mutation', { patch: { testUntil: 90 } });
  check('mutation', { patch: { testUntil: 90 }, storedUntil: 90 }, true);
});

const { log, tunnels } = sample.soak;
type Tunnel = typeof tunnels[number];
function change(port: number, patch: Partial<Tunnel>): Tunnel[] {
  return tunnels.map(t => t.port === port ? Object.assign({}, t, patch) : t);
}

test('a private transition cuts the affected siblings while a second tenant keeps receiving frames', () => {
  check('soak', { tunnels: [] });
  const healthy = tunnels.map(t => Object.assign({}, t, { privateCut: false, framesDuringHold: 1, interruptions: 0 }));
  check('soak', { affectedTenant: 'absent', tunnels: healthy });
  check('soak', { tunnels: change(3, { tenant: 'a', privateCut: true, framesDuringHold: 0 }) });
  check('soak', { tunnels: change(3, { port: 1 }) });
  check('soak', { tunnels: change(2, { privateCut: false }) });
  check('soak', { tunnels: change(1, { framesDuringHold: 1 }) });
  check('soak', { tunnels: change(3, { framesDuringHold: 0 }) });
  check('soak', { tunnels: change(3, { interruptions: 1 }) });
  check('soak', { tunnels: change(3, { privateCut: true }) });
});

test('a lagged completion must not reorder the arrival log or hide missing fault coverage', () => {
  check('soak', { log: log.toSorted((a, b) => a.answered - b.answered) });
  for (const answered of [79, 80]) check('soak', { log: log.map(r => r.port === 1 ? { ...r, answered } : r) });
  check('soak', { log: log.map(r => r.port === 3 ? { ...r, arrived: 75 } : r) }, true);
  const other = { port: 4, arrived: 96, answered: 97, status: 'ok' as const, retryAfter: 0 };
  check('soak', { log: [...log, other] });
  check('soak', { log: log.map(r => r.status === 'unknown' ? { ...r, status: 'ok' } : r) });
  check('soak', { log: log.map(r => ({ ...r, arrived: r.arrived + 30 })) });
  check('soak', { log: log.slice(0, 2) });
  check('soak', { log: log.map(r => r.port === 2 ? { ...r, port: 4 } : r) });
});

test('only a still-paused tunnel gets the longer End budget and both media counts must drain', () => {
  check('soak', { remainingPushes: 1 });
  check('soak', { normalBudget: 50 }, true);
  check('soak', { normalBudget: 51 });
  check('soak', { remainingStreams: 1 });
  check('soak', { tunnels: change(1, { darkAt: 151 }) });
  check('soak', { tunnels: change(3, { darkAt: 131 }) });
  check('soak', { tunnels: change(3, { darkAt: 99 }) });
  check('soak', { log: log.map(r => ({ ...r, retryAfter: 10 })) });
  const ok = { port: 1, arrived: 96, answered: 100, status: 'ok' as const, retryAfter: 0 };
  check('soak', { log: [...log, ok] });
  check('soak', { log: [...log, { ...ok, answered: 101 }] }, true);
});

test('a blind unknown does not block recovery, but private evidence, a stale sibling or a second press do', () => {
  check('soak', { extraPresses: 1 });
  check('soak', { tunnels: change(2, { word: 'private' }) });
  check('soak', { tunnels: change(2, { beforePush: 'refused' }) });
  check('soak', { tunnels: change(2, { privateLatched: true }) });
  check('soak', { tunnels: change(2, { blind: false, word: 'live', readAt: 245 }) });
  check('soak', { tunnels: change(1, { word: 'unknown' }) });
  check('soak', { tunnels: change(1, { word: 'offline', readAt: 210 }) }, true);
  check('soak', { tunnels: change(1, { readAt: 209 }) });
  check('soak', { tunnels: change(2, { resumedAt: 244 }) });
  check('soak', { tunnels: change(3, { readAt: 242, resumedAt: 244 }) }, true);
  check('soak', { tunnels: change(1, { resumedAt: 251 }) });
  check('soak', { tunnels: change(3, { cutAt: 200 }) });
  check('soak', { tunnels: change(3, { cutAt: 240 }) });
  check('soak', { tunnels: change(3, { readAt: 239, resumedAt: 239 }) });
});
