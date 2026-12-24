import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { businessVaccines, type BusinessEvidence } from './business.ts';
import { runVaccineSuite } from './vaccine.ts';

const fixture = businessVaccines[0]?.fixedFixture;
if (!fixture) throw new Error('Missing business vaccine fixtures');
const sample: BusinessEvidence = fixture;
function fails(id: string, change: Partial<BusinessEvidence>): void {
  const report = runVaccineSuite(businessVaccines, { ...sample, ...change });
  assert.deepEqual(report.rows.filter(row => !row.targetPassed).map(row => row.id), ['VAC-BOS-' + id]);
}

test('nine portable controls reject their broken fixtures and accept the baseline', () => {
  const result = runVaccineSuite(businessVaccines, sample);
  assert.equal(result.selfTestsPassed, 9);
  assert.equal(result.ok, true);
});

test('empty retention selection under strict shell options', () => {
  const run = (body: string) => spawnSync('bash', ['-c', 'set -Eeuo pipefail; list=""; ' + body]).status;
  assert.equal(run('[ -n "$list" ] && :'), 1);
  assert.equal(run('if [ -n "$list" ]; then :; fi'), 0);
});

test('bare links, host drift and new failures at threshold', () => {
  fails('013', { links: { ...sample.links, invite: '/invite' } });
  fails('013', { settings: { ...sample.settings, OTHER_HOST_URL: 'https://other' } });
  fails('014', { failures: [21, 22] });
});

test('poll schema sabotage, stale success and either missing policy fail closed', () => {
  const malformed = JSON.parse('[{"id":"new","created":2}]') as BusinessEvidence['polls'];
  fails('015', { polls: malformed });
  fails('015', { rejectedRenamedField: false });
  fails('015', { briefingExit: 0 });
  for (const p of sample.policies) {
    fails('015', { policies: [p] });
    fails('015', { policies: sample.policies.map(item => item === p ? { ...p, blocked: ['auth'] } : item) });
  }
});

test('ledger mutants require diversity and a real engine, field writers cannot clear tabs', () => {
  fails('016', { engine: 'memory' });
  fails('016', { mutants: sample.mutants.map(m => ({ rule: m.rule, killed: m.killed, id: 'duplicate' })) });
  fails('016', { mutants: sample.mutants.map(m => ({ id: m.id, killed: m.killed, rule: sample.mutants[0]?.rule ?? '' })) });
  fails('016', { mutants: sample.mutants.map(m => ({ id: m.id, rule: m.rule, killed: false })) });
  fails('017', { writes: [{ resource: 'sheet', field: 'price', writer: 'pricing', operation: ':clear' }] });
});

test('release gates reject false greens, partial discovery and unfinished pairs', () => {
  const r = sample.release;
  for (const change of [
    { rc: 1, passed: 0, skipped: 171 }, { rc: 1 }, { passed: 0 }, { failed: 1 },
    { executed: [] }, { executed: ['core', 'ops'] }, { executed: ['core', 'vaccines'] },
    { completed: [r.completed[0], r.completed[0]].filter(pair => pair !== undefined) },
    { planned: [] }, ...['NaN', '0', '-1', '1.5'].map(workers => ({ workers })),
  ]) fails('018', { release: { ...r, ...change } });
});

test('tier shares telescope in either order and balances retain the low bit', () => {
  const ledger = sample.ledger;
  fails('019', { ledger: { ...ledger, returns: [{ units: 6n, reversed: [3000n, 3000n] }] } });
  fails('019', { ledger: { ...ledger, returns: ledger.returns.map(row =>
    ({ units: row.units, reversed: ledger.earned.map(amount => amount * row.units / ledger.quantity) })) } });
  fails('019', { ledger: { ...ledger, days: ledger.days.map(day =>
    ({ incoming: day.incoming, outgoing: day.outgoing, closing: BigInt(Number(day.closing)) })) } });
  const reversed = { ...ledger, earned: ledger.earned.toReversed(),
    returns: ledger.returns.map(row => ({ units: row.units, reversed: row.reversed.toReversed() })) };
  assert.ok(runVaccineSuite(businessVaccines, { ...sample, ledger: reversed }).ok);
});

test('a reset finishing across await invalidates the parking decision', () => {
  const cache = sample.cache;
  for (const prefix of [['ready-empty', 'resets-active', 'await'], ['ready-empty'], ['resets-active']]) {
    fails('020', { cache: { ...cache, events: [...prefix, ...cache.events.slice(3)] } });
  }
  for (const pool of cache.initialized) {
    fails('020', { cache: { ...cache, closedOnError: [pool] } });
  }
});

test('catalog drift, stale plan and interrupted or mixed publications fail closed', () => {
  const cache = sample.cache;
  for (const name of cache.catalogs) {
    fails('020', { cache: { ...cache, catalogs: cache.catalogs.filter(item => item !== name) } });
  }
  fails('020', { cache: { ...cache, serializedPlan: '[]' } });
  for (const step of ['lock', 'invalidate', 'publish']) {
    fails('020', { cache: { ...cache, events: cache.events.filter(event => event !== step) } });
  }
  for (const file of Object.keys(cache.outputs)) {
    fails('020', { cache: { ...cache, outputs: { ...cache.outputs, [file]: Buffer.from('stale') } } });
  }
});

test('baseline covers every ledger rule and the required release and link controls', () => {
  assert.equal(new Set(sample.mutants.map(m => m.rule)).size, 7);
  assert.deepEqual(sample.release.required, ['core', 'ops', 'vaccines']);
  for (const p of sample.policies) {
    assert.deepEqual(p.blocked, ['auth', 'token', 'sign-in']);
  }
});

test('empty evidence and zero limits cannot satisfy controls', () => {
  fails('014', { threshold: 0, halted: true });
  fails('017', { writes: [] });
  const r = sample.release;
  fails('018', { release: { ...r, required: [''], executed: [...r.executed, ''] } });
  fails('019', { ledger: { ...sample.ledger, quantity: 0n, returns: [] } });
  fails('019', { ledger: { ...sample.ledger, days: [] } });
  fails('020', { cache: { ...sample.cache, initialized: [] } });
});

test('poll order is immaterial and the same writer may update twice', () => {
  const result = runVaccineSuite(businessVaccines, {
    ...sample, polls: sample.polls.toReversed(), writes: [...sample.writes, ...sample.writes],
  });
  assert.equal(result.ok, true);
});
