import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admitEventAmount, checkCanonicalIdJoin, checkDeadSecurityGates, checkDestinationLinks, checkPolicyRowExpiry, checkPublicCopy,
  evaluateExpectedRedLedger, exportedGuards, gaugeIsFresh, isIsoDay, matchTokens, packageOf, resolveCanonicalId, scopedReplayKey,
} from './wg02-security.ts';
import { codes } from './test-util.ts';

describe('WG02-R1 checkDeadSecurityGates', () => {
  const policy = [
    'export function assertCopySafe(text: string): void {}',
    'export const linkGuard = (u: string): boolean => true;',
    'export async function assertLinkSafe(u: string) {}',
    'export function helper() {}',
  ].join('\n');

  test('finds guard exports by name', () => {
    assert.deepEqual(exportedGuards(policy), ['assertCopySafe', 'assertLinkSafe', 'linkGuard']);
    assert.equal(packageOf('packages/policy/src/guards.ts'), 'packages/policy');
    assert.equal(packageOf('src/a/b.ts'), 'src/a');
    assert.equal(packageOf('top.ts'), '.');
  });

  test('RED: a guard called only by its tests and its own package is dead', () => {
    const r = checkDeadSecurityGates({
      'packages/policy/guards.ts': policy,
      'packages/policy/index.ts': "export { assertCopySafe, linkGuard, assertLinkSafe } from './guards.ts';",
      'packages/policy/guards.test.ts': 'assertCopySafe("x"); linkGuard("y"); assertLinkSafe("z");',
      'packages/app/test/e2e.ts': 'assertLinkSafe("z");',
      'packages/app/send.ts': 'import { assertCopySafe } from "../policy/index.ts"; assertCopySafe(body);',
    });
    assert.equal(r.ok, false);
    assert.deepEqual(r.findings.map((f) => f.subject), ['packages/policy/guards.ts#assertLinkSafe', 'packages/policy/guards.ts#linkGuard']);
    assert.equal(r.stats['guards'], 3);
  });

  test('a mention inside a longer identifier is not a call', () => {
    const r = checkDeadSecurityGates({ 'packages/p/g.ts': 'export function assertXSafe() {}', 'packages/q/u.ts': 'assertXSafeLegacy();' });
    assert.deepEqual(codes(r), ['dead-guard']);
  });

  test('GREEN: every guard has a production caller in another package; prefixes scope the scan', () => {
    const sources = {
      'packages/policy/guards.ts': policy,
      'packages/app/send.ts': 'assertCopySafe(b); linkGuard(u); await assertLinkSafe(u);',
      'packages/other/lonely.ts': 'export function unusedGuard() {}',
    };
    assert.equal(checkDeadSecurityGates(sources).ok, false);
    assert.equal(checkDeadSecurityGates(sources, { policyPrefixes: ['packages/policy/'] }).ok, true);
  });
});

describe('WG02-R2 checkCanonicalIdJoin', () => {
  const entities = [{ id: 'site-a', aliases: ['a', 'Site A'] }, { id: 'site-b' }];

  test('RED: split-ID tables (alias keys, unknown keys, fall-through) are caught', () => {
    const r = checkCanonicalIdJoin(entities, [
      { name: 'byId', keys: ['site-a', 'site-b'] },
      { name: 'bySlug', keys: ['a', 'site-b', 'site-c'] },
    ]);
    assert.deepEqual(codes(r), ['alias-key', 'missing-id', 'unknown-key']);
  });

  test('RED: an alias that collides with another id is a duplicate', () => {
    assert.deepEqual(codes(checkCanonicalIdJoin([{ id: 'x' }, { id: 'y', aliases: ['x'] }], [])), ['duplicate-id']);
  });

  test('GREEN: canonical keys only; partial tables may opt out of totality', () => {
    const r = checkCanonicalIdJoin(entities, [{ name: 'byId', keys: ['site-a', 'site-b'] }, { name: 'extras', keys: ['site-b'], total: false }]);
    assert.equal(r.ok, true);
  });

  test('one resolver: ids and folded aliases agree, unknown never defaults', () => {
    for (const raw of ['site-a', 'a', 'Site A', 'Sіte­ A']) assert.equal(resolveCanonicalId(entities, raw), 'site-a', raw);
    assert.equal(resolveCanonicalId(entities, 'site-z'), undefined);
  });
});

describe('WG02-R8 checkPolicyRowExpiry', () => {
  const today = '2026-12-10';

  test('RED: missing, malformed, inverted, future and expired rows fail closed', () => {
    const r = checkPolicyRowExpiry([
      { id: 'none' },
      { id: 'bad', verifiedOn: '2026-02-30', expiresAt: '2027-01-01' },
      { id: 'inv', verifiedOn: '2026-06-01', expiresAt: '2026-05-01' },
      { id: 'fut', verifiedOn: '2026-12-11', expiresAt: '2027-12-11' },
      { id: 'exp', verifiedOn: '2026-01-01', expiresAt: today },
      'not-a-row',
    ], today);
    assert.deepEqual(codes(r), ['bad-date', 'expired', 'future-verified', 'inverted-window', 'missing-date', 'missing-date']);
  });

  test('RED: an ambient-looking or malformed today is refused', () => {
    assert.deepEqual(codes(checkPolicyRowExpiry([], '2026-12-10T00:00:00Z')), ['bad-today']);
  });

  test('GREEN: a row verified in the past that expires tomorrow is valid', () => {
    assert.equal(checkPolicyRowExpiry([{ id: 'ok', verifiedOn: '2026-01-01', expiresAt: '2026-12-11' }], today).ok, true);
    assert.equal(isIsoDay('2024-02-29'), true);
    assert.equal(isIsoDay('2026-02-29'), false);
  });
});

describe('WG02-R11 evaluateExpectedRedLedger', () => {
  const full = { owner: 'lane-a', since: '2026-12-01' };

  test('RED: malformed entries and silent rot are hard findings', () => {
    const r = evaluateExpectedRedLedger([
      { ...full, bugId: '', test: 't1', status: 'red' },
      { ...full, bugId: 'B2', test: '', status: 'red' },
      { ...full, bugId: 'B3', test: 't3', status: 'pending' },
      { ...full, bugId: 'B4', test: 't4', status: 'red' },
      { ...full, bugId: 'B5', test: 't5', status: 'red' },
      { ...full, bugId: 'B6', test: 't6', status: 'fixed' },
      { ...full, bugId: 'B7', test: 't5', status: 'red' },
    ], { t1: 'fail', t3: 'fail', t5: 'pass', t6: 'fail', stray: 'fail' });
    assert.deepEqual(codes(r), [
      'bad-status', 'duplicate-entry', 'missing-bug-id', 'missing-test', 'not-run', 'regressed', 'turned-green', 'turned-green', 'unlisted-red',
    ]);
  });

  test('GREEN: pinned reds stay red, fixed stay green; missing owner/date only warns', () => {
    const r = evaluateExpectedRedLedger([
      { ...full, bugId: 'B1', test: 't1', status: 'red' },
      { bugId: 'B2', test: 't2', status: 'fixed' },
    ], { t1: 'fail', t2: 'pass', other: 'pass' });
    assert.equal(r.ok, true);
    assert.equal(r.stats['red'], 1);
    assert.deepEqual(codes(r), ['missing-owner-date']);
  });
});

describe('WI01 checkDestinationLinks', () => {
  const hosts = { shop: 'shop.example.com', blog: 'blog.example.org' };

  test('RED: wrong host, smuggled host, port, scheme, credentials, malformed, unknown destination', () => {
    const r = checkDestinationLinks([
      { field: 'a', url: 'https://blog.example.org/x', destination: 'shop' },
      { field: 'b', url: 'https://shop.example.com.evil.test/', destination: 'shop' },
      { field: 'c', url: 'https://shop.example.com:8443/', destination: 'shop' },
      { field: 'd', url: 'http://shop.example.com/', destination: 'shop' },
      { field: 'e', url: ['https', '://user:', 'pw', '@shop.example.com/'].join(''), destination: 'shop' },
      { field: 'f', url: 'not a url', destination: 'shop' },
      { field: 'g', url: 'https://shop.example.com/', destination: 'nope' },
      { field: 'h', url: 'javascript:alert(1)', destination: 'shop' },
    ], hosts);
    assert.deepEqual(codes(r), [
      'bad-scheme', 'bad-scheme', 'credentials', 'host-mismatch', 'host-mismatch', 'malformed-url', 'nonstandard-port', 'unknown-destination',
    ]);
  });

  test('GREEN: exact host over https with tracking tags', () => {
    const r = checkDestinationLinks([{ field: 'cta', url: 'https://SHOP.example.com/p?utm_source=x', destination: 'shop' }], hosts);
    assert.equal(r.ok, true);
  });
});

describe('WG02-R12 / WI01 checkPublicCopy', () => {
  const deny = ['banned word', 'forbidden'];

  test('RED: folded evasions and bare domains in public copy are caught', () => {
    const r = checkPublicCopy([
      { field: 'p1', text: 'This has a bаnned­ word in it', public: true },
      { field: 'p2', text: 'f o r b i d d e n stuff', public: true },
      { field: 'p3', text: 'find us at exаmple [.] com', public: true },
    ], deny);
    assert.deepEqual(codes(r), ['bare-domain', 'denied-term', 'denied-term']);
  });

  test('GREEN: internal routing fields are skipped; prose with short words and allowed domains passes', () => {
    const r = checkPublicCopy([
      { field: 'route', text: 'forbidden destination other.example', public: false },
      { field: 'copy', text: 'Come say hi, we are unforbiddenly cheerful. Visit example.com', public: true },
    ], deny, ['example.com']);
    assert.equal(r.ok, true);
    assert.deepEqual(matchTokens('b a n, ok'), ['ban', 'ok']);
  });
});

describe('WG02-R5/R9/R10 replay key, admission, freshness', () => {
  test('equal receipts from two sources never collide; format chars do not split one source', () => {
    assert.notEqual(scopedReplayKey('src-a', 'r1'), scopedReplayKey('src-b', 'r1'));
    assert.notEqual(scopedReplayKey('a|1', '2'), scopedReplayKey('a', '1|2'));
    assert.equal(scopedReplayKey('src​-a', 'r1'), scopedReplayKey('src-a', 'r1'));
  });

  test('admission: credit within ceiling, quarantine above or unknown, reject wrong types', () => {
    const ceilings = { s1: 1000 };
    assert.deepEqual(admitEventAmount(1000, 's1', ceilings), { verdict: 'credit', amount: 1000 });
    assert.equal(admitEventAmount(1001, 's1', ceilings).verdict, 'quarantine');
    assert.equal(admitEventAmount(5, 's2', ceilings).verdict, 'quarantine');
    for (const bad of [10n, '10', 1.5, 0, -1, Number.NaN, null]) assert.equal(admitEventAmount(bad, 's1', ceilings).verdict, 'reject', String(bad));
  });

  test('gauge freshness: TTL boundary is absent, future heartbeat is unknown, new heartbeat reappears', () => {
    assert.equal(gaugeIsFresh(1000, 1999, 1000, 100), true);
    assert.equal(gaugeIsFresh(1000, 2000, 1000, 100), false);
    assert.equal(gaugeIsFresh(10 ** 12, 2000, 1000, 100), false);
    assert.equal(gaugeIsFresh(2000, 2500, 1000, 100), true);
    assert.equal(gaugeIsFresh(1000, Number.NaN, 1000, 100), false);
    assert.equal(gaugeIsFresh(1000, 1000, 0, 100), false);
  });
});
