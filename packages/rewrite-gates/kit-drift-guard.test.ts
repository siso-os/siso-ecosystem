import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkDrift, compareSemver, parseKitLock, parseSemver } from './kit-drift-guard.ts';
import type { UpstreamKit } from './kit-drift-guard.ts';
import { codes } from './test-util.ts';

const upstream: UpstreamKit = {
  version: '1.8.0',
  ref: 'b'.repeat(40),
  graduated: [
    { id: 'wire-reachability', since: '1.8.0' },
    { id: 'feature-parity', since: '1.8.0' },
    { id: 'float-money', since: '1.2.0' },
    { id: 'future-gate', since: '1.9.0' },
  ],
};

const current = {
  schema: 'siso.kit-lock/2',
  kitVersion: '1.8.0',
  bedrockRef: 'b'.repeat(40),
  bedrock: '../upstream-kit',
  enabledGates: ['wire-reachability', 'feature-parity', 'float-money'],
};

describe('kit-drift-guard', () => {
  test('semver parse and compare', () => {
    assert.deepEqual(parseSemver('v1.8.3'), { major: 1, minor: 8, patch: 3 });
    assert.deepEqual(parseSemver('2.0.0-rc.1'), { major: 2, minor: 0, patch: 0 });
    assert.equal(parseSemver('1.8'), undefined);
    const a = parseSemver('1.7.9');
    const b = parseSemver('1.8.0');
    assert.ok(a !== undefined && b !== undefined);
    assert.ok(compareSemver(a, b) < 0);
  });

  test('passes a current lock that runs every graduated gate', () => {
    const r = checkDrift(current, upstream);
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), []);
    assert.equal(r.stats['minorsBehind'], 0);
  });

  test('one minor behind is tolerated; the gate it has not graduated to yet is not required', () => {
    const r = checkDrift({ ...current, kitVersion: '1.7.4' }, { ...upstream, graduated: upstream.graduated.slice(2) });
    assert.equal(r.ok, true);
  });

  test('a lock several minors behind with no gate list fails on drift and on every skipped gate (planted fault)', () => {
    const stale = { kitVersion: '1.2.0', bedrockRef: 'a'.repeat(40), bedrock: '../upstream-kit' };
    const r = checkDrift(stale, upstream);
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['GRADUATED_GATE_SKIPPED', 'GRADUATED_GATE_SKIPPED', 'GRADUATED_GATE_SKIPPED', 'MINOR_DRIFT']);
    assert.equal(r.stats['minorsBehind'], 6);
    assert.equal(r.findings.some((f) => f.subject === 'future-gate'), false);
  });

  test('a skipped gate may be waived only with a reason', () => {
    const lock = { ...current, enabledGates: ['wire-reachability', 'float-money'] };
    assert.deepEqual(codes(checkDrift({ ...lock, waivedGates: { 'feature-parity': 'no incumbent: greenfield repo' } }, upstream)), []);
    assert.deepEqual(codes(checkDrift({ ...lock, waivedGates: { 'feature-parity': 'meh' } }, upstream)), ['GRADUATED_GATE_SKIPPED']);
  });

  test('major drift, a lock ahead of upstream and a different commit at the same version', () => {
    assert.ok(codes(checkDrift({ ...current, kitVersion: '0.9.0' }, upstream)).includes('MAJOR_BEHIND'));
    assert.ok(codes(checkDrift({ ...current, kitVersion: '1.9.0' }, upstream)).includes('LOCK_AHEAD'));
    const moved = checkDrift({ ...current, bedrockRef: 'c'.repeat(40) }, upstream);
    assert.deepEqual(codes(moved), ['REF_MISMATCH']);
    assert.equal(moved.ok, true);
  });

  test('a lock carrying a machine-specific absolute path fails', () => {
    const home = ['', 'srv', 'build', 'kit'].join('/');
    const r = checkDrift({ ...current, kitRoot: home }, upstream);
    assert.deepEqual(codes(r), ['LOCK_ABSOLUTE_PATH']);
    assert.equal(r.findings[0]?.subject, 'kit.lock:kitRoot');
    assert.deepEqual(parseKitLock({ ...current, extra: { roots: ['C:\\kit'] } })?.absolutePaths, ['extra.roots[0]']);
  });

  test('invalid locks fail closed', () => {
    assert.deepEqual(codes(checkDrift(null, upstream)), ['LOCK_INVALID']);
    assert.ok(codes(checkDrift({ kitVersion: 'latest' }, upstream)).includes('LOCK_BAD_VERSION'));
    assert.ok(codes(checkDrift({ ...current, bedrockRef: undefined }, upstream)).includes('LOCK_NO_REF'));
  });
});
