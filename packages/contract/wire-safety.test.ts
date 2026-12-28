import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  createFieldErrors,
  createReplayLedger,
  CSV_WHITESPACE_SPELLINGS,
  decodeCanonicalBase64Url,
  escapeCsvCell,
  fieldErrorsFromEntries,
  getFieldError,
  hasFieldErrors,
  isCanonicalBase64Url,
  neutralizeCsvFormula,
  nulSafeJsonReviver,
  parseJsonNoNul,
  setFieldError,
  verifyCanonicalBase64UrlMac,
  verifyHmacBase64Url,
} from './wire-safety.ts';

test('canonical base64url MAC verifier refuses spare-bit respellings and padding', () => {
  const secret = 'test-signing-key-not-a-secret';
  const payload = 'event:123:payload';
  const digest = createHmac('sha256', secret).update(payload).digest();
  const canonical = digest.toString('base64url');
  assert.equal(canonical.length, 43); // 32 bytes -> 43 chars (2 spare trailing bits)

  assert.equal(isCanonicalBase64Url(canonical), true);
  assert.equal(verifyHmacBase64Url(payload, secret, canonical).ok, true);
  assert.equal(verifyCanonicalBase64UrlMac(canonical, digest).ok, true);

  // Flip the 2 unused low bits of the final base64url character: decodes to identical bytes but is non-canonical.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const lastIdx = alphabet.indexOf(canonical[canonical.length - 1] ?? '');
  assert.ok(lastIdx >= 0);
  const mutatedChar = alphabet[(lastIdx ^ 1) % alphabet.length] ?? '';
  const respelled = `${canonical.slice(0, -1)}${mutatedChar}`;
  assert.notEqual(respelled, canonical);
  assert.deepEqual(Buffer.from(respelled, 'base64url'), digest);

  assert.equal(isCanonicalBase64Url(respelled), false);
  const decodedRespell = decodeCanonicalBase64Url(respelled, digest.byteLength);
  assert.equal(decodedRespell.ok, false);
  assert.equal(verifyHmacBase64Url(payload, secret, respelled).ok, false);

  // Padding, standard base64 chars, empty, length mod 4 === 1, and wrong digest are refused.
  for (const bad of ['', 'a', `${canonical}=`, `${canonical.slice(0, -1)}+`, `${canonical.slice(0, -1)}/`]) {
    assert.equal(isCanonicalBase64Url(bad), false, bad);
  }
  const wrongMac = createHmac('sha256', secret).update('other').digest().toString('base64url');
  assert.deepEqual(verifyHmacBase64Url(payload, secret, wrongMac), { ok: false, error: 'mac-mismatch' });
});

test('bounded replay ledger returns 503 when full, still rejects live replays, and sweeps on nowMs advance', () => {
  const ledger = createReplayLedger({ maxEntries: 2, defaultTtlMs: 1_000 });
  assert.throws(() => createReplayLedger({ maxEntries: 0 }), RangeError);
  assert.throws(() => createReplayLedger({ maxEntries: 1, defaultTtlMs: 0 }), RangeError);

  const r1 = ledger.checkAndRecord('nonce-1', 100);
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 200);

  const r2 = ledger.checkAndRecord('nonce-2', 200);
  assert.equal(r2.ok, true);
  assert.equal(r2.size, 2);

  // Ledger is now full: new key MUST fail closed with 503 without evicting live keys.
  const full = ledger.checkAndRecord('nonce-3', 300);
  assert.equal(full.ok, false);
  assert.equal(full.status, 503);
  if (!full.ok) assert.equal(full.reason, 'ledger-full');

  // While full, live replays MUST still be rejected with 409 (never dropped or bypassed).
  const replay = ledger.checkAndRecord('nonce-1', 300);
  assert.equal(replay.ok, false);
  assert.equal(replay.status, 409);
  if (!replay.ok) assert.equal(replay.reason, 'replay');
  assert.equal(ledger.has('nonce-1', 300), true);
  assert.equal(ledger.has('nonce-2', 300), true);

  // Advancing nowMs past nonce-1 expiry (1100) sweeps nonce-1 while keeping nonce-2 (1200).
  const r3 = ledger.checkAndRecord('nonce-3', 1_100);
  assert.equal(r3.ok, true);
  assert.equal(r3.status, 200);
  assert.equal(ledger.size(1_100), 2);
  assert.equal(ledger.has('nonce-1', 1_100), false);
  assert.equal(ledger.has('nonce-2', 1_100), true);

  // Invalid inputs are refused deterministically.
  assert.equal(ledger.checkAndRecord('', 1_100).status, 400);
  assert.equal(ledger.checkAndRecord('nonce-4', Number.NaN).status, 400);
  assert.equal(ledger.checkAndRecord('nonce-4', 1_100, -1).status, 400);

  // Explicit sweep clears expired entries.
  assert.equal(ledger.sweep(5_000), 2);
  assert.equal(ledger.size(), 0);
  ledger.clear();
  assert.equal(ledger.size(), 0);
});

test('NUL-byte JSON reviver rejects NUL in keys, values, and raw text', () => {
  assert.throws(() => nulSafeJsonReviver('good', 'bad\0value'), SyntaxError);
  assert.throws(() => nulSafeJsonReviver('bad\0key', 'ok'), SyntaxError);
  assert.equal(nulSafeJsonReviver('good', 'clean'), 'clean');

  const okParsed = parseJsonNoNul('{"a":1,"b":["ok",true,null]}');
  assert.deepEqual(okParsed, { ok: true, value: { a: 1, b: ['ok', true, null] } });

  assert.equal(parseJsonNoNul('{"a":"hello\\u0000world"}').ok, false);
  assert.equal(parseJsonNoNul('{"ke\\u0000y":"val"}').ok, false);
  assert.equal(parseJsonNoNul('{"a":"\0"}').ok, false);
  assert.equal(parseJsonNoNul('{not-json').ok, false);
});

test('null-prototype field-error bag safely handles constructor, __proto__, and toString', () => {
  const bag = createFieldErrors();
  assert.equal(Object.getPrototypeOf(bag), null);
  assert.equal(hasFieldErrors(bag), false);
  assert.equal(getFieldError(bag, 'constructor'), undefined);
  assert.equal(getFieldError(bag, '__proto__'), undefined);
  assert.equal(getFieldError(bag, 'toString'), undefined);

  setFieldError(bag, 'constructor', 'must be string');
  setFieldError(bag, '__proto__', 'forbidden field');
  setFieldError(bag, 'toString', 'too short');

  assert.equal(hasFieldErrors(bag), true);
  assert.equal(getFieldError(bag, 'constructor'), 'must be string');
  assert.equal(getFieldError(bag, '__proto__'), 'forbidden field');
  assert.equal(getFieldError(bag, 'toString'), 'too short');
  assert.deepEqual(Object.keys(bag).toSorted(), ['__proto__', 'constructor', 'toString']);

  // Verify Object.prototype was not mutated.
  const plain: Record<string, unknown> = {};
  assert.equal(plain['__proto__'], Object.prototype);
  assert.equal(typeof plain['toString'], 'function');

  const built = fieldErrorsFromEntries([['__proto__', 'bad'], ['constructor', 'nope']]);
  assert.equal(Object.getPrototypeOf(built), null);
  assert.equal(getFieldError(built, '__proto__'), 'bad');
  assert.equal(getFieldError(built, 'constructor'), 'nope');
});

test('CSV formula neutralization handles all 15 whitespace spellings, format chars, and formula triggers', () => {
  assert.equal(CSV_WHITESPACE_SPELLINGS.length, 15);
  assert.equal(new Set(CSV_WHITESPACE_SPELLINGS).size, 15);

  for (const ws of CSV_WHITESPACE_SPELLINGS) {
    for (const prefix of ['=', '+', '-', '@']) {
      const cell = `${ws}${prefix}SUM(A1:A2)`;
      const out = neutralizeCsvFormula(cell);
      assert.equal(out, `'${cell}`, `expected neutralization for U+${ws.codePointAt(0)?.toString(16)} + ${prefix}`);
    }
  }

  // Additional Unicode format/separator spellings and leading control chars.
  for (const extra of ['\u200B', '\uFEFF', '\u2007', '\u2028', '\u2029', '\u180E']) {
    const cell = `${extra}=1+1`;
    assert.equal(neutralizeCsvFormula(cell), `'${cell}`);
  }
  assert.equal(neutralizeCsvFormula('\ttext'), "'\ttext");
  assert.equal(neutralizeCsvFormula('\rtext'), "'\rtext");
  assert.equal(neutralizeCsvFormula('\ntext'), "'\ntext");

  // Safe values stay untouched.
  assert.equal(neutralizeCsvFormula(''), '');
  assert.equal(neutralizeCsvFormula('hello world'), 'hello world');
  assert.equal(neutralizeCsvFormula('42'), '42');
  assert.equal(escapeCsvCell('a,"b"'), '"a,""b"""');
  assert.equal(escapeCsvCell('\u00A0=1+1'), "'\u00A0=1+1");
  assert.equal(escapeCsvCell(null), '');
});
