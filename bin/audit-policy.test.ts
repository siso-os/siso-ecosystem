import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';
import { signReleaseRun } from '../packages/deploy/index.ts';
import { makeTmp, put, runTs } from '../test-support/support.ts';
import { audit } from '../test-support/audit.ts';

test('a release needs the signed run, pinned signer and exact service version', t => {
  const dir = makeTmp(t), commit = 'a'.repeat(40), at = '2026-01-01T00:00:00Z';
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signed = signReleaseRun({ ranOn: 'ci', services: { api: commit },
    steps: [{ id: 'smoke', exit: 0, outcome: 'pass', kind: 'real', bodySha256: 'b'.repeat(64) }] },
  { id: 'run/1', commit, at, keyName: 'ci', key: privateKey });
  const want = { commit, now: Date.parse(at), maxAgeMs: 60000, requiredSteps: ['smoke'], needsReal: ['smoke'], services: ['api'],
    keys: { ci: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } };
  assert.deepEqual(audit(dir, 'receipt', signed, 0, want)['reasons'], []);
  const edited = { ...signed, run: { ...signed.run, services: { api: 'c'.repeat(40) } } };
  assert.match(String(audit(dir, 'receipt', edited, 1, want)['reasons']), /not the one that was signed.*api: ran/);
  assert.match(String(audit(dir, 'receipt', signed, 1, { ...want, keys: {} })['reasons']), /no pinned key/);
});

test('recorded denial must withhold cross-tenant markers even on a 403', t => {
  const dir = makeTmp(t), denied = { decision: 'deny', status: 403, headers: {}, body: '', forbiddenCanaries: ['TEST_MARKER'] };
  assert.deepEqual(audit(dir, 'access', [denied], 0)['findings'], []);
  const result = audit(dir, 'access', [{ ...denied, body: 'TEST_MARKER' }, { ...denied, status: 200 }], 1);
  assert.deepEqual(result['findings'], [{ index: 0, code: 'TENANT_CANARY_LEAK' }, { index: 1, code: 'DENIED_PRINCIPAL_ALLOWED' }]);
});

test('public copy matches spaced words while permitting an approved domain', t => {
  const dir = makeTmp(t), policy = { denyTerms: ['draft'], allowDomains: ['example.org'] };
  assert.deepEqual(audit(dir, 'copy', { ...policy, fields: { title: 'Visit example.org' } }, 0)['findings'], []);
  assert.partialDeepStrictEqual(audit(dir, 'copy', { ...policy, fields: { title: 'D R A F T' } }, 1),
    { findings: [{ code: 'denied-term', subject: 'title' }] });
});

test('capability replacement requires an explicit override', t => {
  const dir = makeTmp(t), row = { description: 'Export reports', defaultRoles: ['analyst'] };
  const base = { 'reports.export': row }, extension = { ...row, cap: 'reports.export' };
  assert.deepEqual(audit(dir, 'slots', { base, extensions: { export: { ...extension, override: true } } }, 0)['capabilities'], ['reports.export']);
  assert.partialDeepStrictEqual(audit(dir, 'slots', { base, extensions: { export: extension } }, 1), { findings: [{ code: 'SLOT_DUPLICATE' }] });
});

test('a proposed action cannot complete before confirmation', t => {
  const dir = makeTmp(t), legal = [{ from: 'proposed', event: 'confirm' }, { from: 'acting', event: 'complete' }];
  assert.deepEqual(audit(dir, 'actions', legal, 0)['findings'], []);
  assert.deepEqual(audit(dir, 'actions', [{ from: 'proposed', event: 'complete' }], 1)['findings'],
    [{ index: 0, from: 'proposed', event: 'complete' }]);
});

test('scar promotion flags a high-severity universal class with no shipped guard', t => {
  const cwd = makeTmp(t);
  function scan(severity: string, status: number) {
    put(cwd, { 'SCARS.json': [{ id: 's1', title: 'Unbounded queue', universalClass: 'queue-overflow', severity }] });
    const result = runTs('bin/siso.ts', ['scar-promote', '--check', '--json'], { cwd });
    assert.equal(result.status, status, result.stderr);
    return parseJson(result.stdout);
  }
  assert.partialDeepStrictEqual(scan('low', 0), { scars: [{ verdict: 'minor' }] });
  assert.partialDeepStrictEqual(scan('high', 1), { scars: [{ verdict: 'promote', universalClass: 'queue-overflow' }] });
});

test('oss-fast scans text for private terms and known tokens', t => {
  const dir = makeTmp(t);
  assert.deepEqual(audit(dir, 'oss-fast', { denyTerms: ['secretword'], text: 'public release notes\n' }, 0)['findings'], []);
  const bad = audit(dir, 'oss-fast', { denyTerms: ['secretword'], text: 'leaked S E C R E T W O R D\n' }, 1);
  assert.partialDeepStrictEqual(bad, { ok: false, findings: [{ line: 1, rule: 'private-term', tag: 'term#1' }] });
});
