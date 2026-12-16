import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clampEventClock, extractBareDomains, foldForMatching, safeDecodeUntrustedNumber } from './unicode-fold.ts';

const reason = (p: { readonly ok: boolean; readonly error?: string }): string => (p.ok ? 'ok' : (p.error ?? ''));

describe('foldForMatching (WG02-R6 one comparison form)', () => {
  it('planted evasions fold to the plain label', () => {
    assert.equal(foldForMatching('ban­ned'), 'banned'); // soft hyphen
    assert.equal(foldForMatching('ban​ned⁠'), 'banned'); // zero-width space, word joiner
    assert.equal(foldForMatching('bаnnеd'), 'banned'); // Cyrillic a, e
    assert.equal(foldForMatching('РОСХ'), 'pocx');// Cyrillic capitals P O C X
    assert.equal(foldForMatching('іуѕј'), 'iysj');
    assert.equal(foldForMatching('ραον'), 'paov'); // Greek rho alpha omicron nu
    assert.equal(foldForMatching('b́änned'), 'banned'); // combining marks
    assert.equal(foldForMatching('café'), 'cafe'); // precomposed accent
    assert.equal(foldForMatching('ＢＡＮＮＥＤ'), 'banned'); // fullwidth, case-swapped
    assert.equal(foldForMatching('  ban  \t\nned  '), 'ban ned'); // separator collapse
  });

  it('leet folding is opt-in and leaves numbers alone by default', () => {
    assert.equal(foldForMatching('Fr33 C4$h'), 'fr33 c4$h');
    assert.equal(foldForMatching('Fr33 C4$h', { leet: true }), 'free cash');
  });

  it('clean controls pass through unchanged', () => {
    assert.equal(foldForMatching('hello world'), 'hello world');
    assert.equal(foldForMatching(''), '');
    assert.equal(foldForMatching('order 42 shipped'), 'order 42 shipped');
  });
});

describe('extractBareDomains', () => {
  it('catches obfuscated bare domains', () => {
    assert.deepEqual(extractBareDomains('visit ex­ample.com now'), ['example.com']);
    assert.deepEqual(extractBareDomains('visit exаmple.com now'), ['example.com']);
    assert.deepEqual(extractBareDomains('go to example [.] com or example(dot)net'), ['example.com', 'example.net']);
    assert.deepEqual(extractBareDomains('ｅｘａｍｐｌｅ．ｏｒｇ'), ['example.org']);
    assert.deepEqual(extractBareDomains('mail me: a@sub.example.com, https://x.example.org/p'), ['sub.example.com', 'x.example.org']);
  });

  it('ignores prose, versions and abbreviations', () => {
    assert.deepEqual(extractBareDomains('see you at 5.30, e.g. later, version 1.2.3'), []);
    assert.deepEqual(extractBareDomains('a normal sentence. Another one.'), []);
  });
});

describe('clampEventClock (WG02-R4)', () => {
  const now = 1_000_000;
  it('accepts inside the window', () => {
    assert.deepEqual(clampEventClock(now, now, 5_000), { ok: true, value: now });
    assert.deepEqual(clampEventClock(now + 5_000, now, 5_000), { ok: true, value: now + 5_000 });
    assert.deepEqual(clampEventClock(now - 60_000, now, 5_000, 60_000), { ok: true, value: now - 60_000 });
  });

  it('rejects future poisoning, negative, stale and non-finite times', () => {
    assert.equal(reason(clampEventClock(now + 5_001, now, 5_000)), 'future');
    assert.equal(reason(clampEventClock(Number.MAX_SAFE_INTEGER, now, 5_000)), 'future');
    assert.equal(reason(clampEventClock(-1, now, 5_000)), 'negative');
    assert.equal(reason(clampEventClock(now - 60_001, now, 5_000, 60_000)), 'stale');
    assert.equal(reason(clampEventClock(Number.NaN, now, 5_000)), 'non-finite');
    assert.equal(reason(clampEventClock(Number.POSITIVE_INFINITY, now, 5_000)), 'non-finite');
  });

  it('rejects a broken window instead of accepting everything', () => {
    assert.equal(reason(clampEventClock(now, now, Number.POSITIVE_INFINITY)), 'bad-window');
    assert.equal(reason(clampEventClock(now, now, -1)), 'bad-window');
    assert.equal(reason(clampEventClock(now, Number.NaN, 5_000)), 'bad-window');
    assert.equal(reason(clampEventClock(now, now, 5_000, Number.NaN)), 'bad-window');
  });

  it('a poisoned future event cannot pin later legitimate events', () => {
    let latest = 0;
    for (const at of [now + 10 ** 12, now + 10, now + 20]) {
      const c = clampEventClock(at, now + 20, 1_000);
      if (c.ok && c.value >= latest) latest = c.value;
    }
    assert.equal(latest, now + 20);
  });
});

describe('safeDecodeUntrustedNumber (WG02-R3)', () => {
  it('accepts safe integers in every honest wire form', () => {
    assert.deepEqual(safeDecodeUntrustedNumber(42), { ok: true, value: 42 });
    assert.deepEqual(safeDecodeUntrustedNumber(42n), { ok: true, value: 42 });
    assert.deepEqual(safeDecodeUntrustedNumber(' -7 '), { ok: true, value: -7 });
    assert.deepEqual(safeDecodeUntrustedNumber(0), { ok: true, value: 0 });
  });

  it('rejects bigint crash attempts and unsafe magnitudes without throwing', () => {
    assert.equal(reason(safeDecodeUntrustedNumber(2n ** 64n)), 'not-safe-integer');
    assert.equal(reason(safeDecodeUntrustedNumber(-(2n ** 60n))), 'not-safe-integer');
    assert.equal(reason(safeDecodeUntrustedNumber(2 ** 53)), 'not-safe-integer');
    assert.equal(reason(safeDecodeUntrustedNumber('9007199254740993')), 'not-safe-integer');
    assert.equal(reason(safeDecodeUntrustedNumber(1.5)), 'not-safe-integer');
    assert.equal(reason(safeDecodeUntrustedNumber(Number.NaN)), 'non-finite');
  });

  it('rejects strings that are not plain decimal integers', () => {
    for (const s of ['1e3', '0x10', '', '01', '1_000', '12abc', 'Infinity', '1.0']) {
      assert.equal(reason(safeDecodeUntrustedNumber(s)), 'not-decimal-integer', s);
    }
  });

  it('rejects objects, prototype-pollution carriers and hostile proxies', () => {
    const polluted: unknown = JSON.parse('{"__proto__": {"admin": true}}');
    assert.equal(reason(safeDecodeUntrustedNumber(polluted)), 'prototype-pollution');
    assert.equal(reason(safeDecodeUntrustedNumber({ constructor: 1 })), 'prototype-pollution');
    assert.equal(reason(safeDecodeUntrustedNumber({ valueOf: () => 1 })), 'wrong-type:object');
    const hostile = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('trap'); } });
    assert.equal(reason(safeDecodeUntrustedNumber(hostile)), 'hostile-object');
    assert.equal(reason(safeDecodeUntrustedNumber(null)), 'wrong-type:object');
    assert.equal(reason(safeDecodeUntrustedNumber(undefined)), 'wrong-type:undefined');
    assert.equal(reason(safeDecodeUntrustedNumber(Symbol('x'))), 'wrong-type:symbol');
    assert.equal(reason(safeDecodeUntrustedNumber(true)), 'wrong-type:boolean');
  });
});
