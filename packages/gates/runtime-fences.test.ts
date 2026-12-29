// The leak scanner: a planted canary is found in every spelling and surface, a clean run passes, and no finding repeats the value.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeLeaks, LeakScanner } from './runtime-fences.ts';

const VALUE = 'canary/7f+3a "zq" é9';
const scanner = new LeakScanner({ canaries: [{ label: 'db-password', value: VALUE }] });
const forms = (text: string): string[] => scanner.scanText(text, 'body', '/x').map((h) => h.form);

test('raw, URL-encoded and JSON-escaped canaries are caught', () => {
  assert.deepEqual(forms(`<p>${VALUE}</p>`), ['raw']);
  assert.deepEqual(forms(`?q=${encodeURIComponent(VALUE)}`), ['url']);
  assert.deepEqual(forms(`?q=${encodeURIComponent(VALUE).toLowerCase()}`), ['url'], 'lower-case hex');
  assert.deepEqual(forms(`?q=${encodeURIComponent(VALUE).replaceAll('%20', '+')}`), ['url'], 'form encoding');
  assert.deepEqual(forms(JSON.stringify({ v: VALUE })), ['json']);
  assert.deepEqual(forms(`${VALUE} ${encodeURIComponent(VALUE)}`), ['raw', 'url'], 'both are reported');
});

test('base64 is caught at any offset inside a longer string, in both alphabets', () => {
  for (const before of ['', 'a', 'ab', 'abc', 'user:']) {
    for (const encoding of ['base64', 'base64url'] as const) {
      assert.deepEqual(forms(`x ${Buffer.from(`${before}${VALUE}!tail`).toString(encoding)}`), ['base64'], `${before} ${encoding}`);
    }
  }
});

test('every surface is read, with its line', () => {
  const headers = { etag: 'x', 'set-cookie': ['a=1', `b=${encodeURIComponent(VALUE)}`] };
  const response = scanner.scanResponse({ body: Buffer.from(`ok\n${VALUE}`), headers }, '/me');
  assert.deepEqual(response.map((h) => [h.surface, h.form, h.line]), [['body', 'raw', 2], ['header', 'url', 3]]);
  assert.deepEqual(scanner.scanOutput({ stdout: VALUE, stderr: `\n${VALUE}` }, 'app').map((h) => [h.surface, h.line]), [['stdout', 1], ['stderr', 2]]);
  assert.deepEqual(scanner.scanLog(['fine', 'fine', VALUE], 'app.log').map((h) => h.line), [3]);
});

test('a clean run gives nothing, and a finding never holds the value', () => {
  assert.deepEqual(scanner.scanResponse({ body: 'canary/7f+3a', headers: {} }, '/x'), []);
  const hits = scanner.scanText(VALUE, 'log', 'app');
  assert.equal(describeLeaks(hits), 'app log:1 leaks canary db-password (raw)');
  assert.ok(!JSON.stringify(hits).includes('7f'));
});

test('an allowance covers its own canary, surface and source, and nothing else', () => {
  const allowed = new LeakScanner({
    canaries: [{ label: 'csrf', value: 'csrf-canary-0001' }],
    allow: [{ label: 'csrf', surface: 'body', source: '/form', reason: 'the form must carry its own token' }],
  });
  assert.deepEqual(allowed.scanText('csrf-canary-0001', 'body', '/form'), []);
  assert.equal(allowed.scanText('csrf-canary-0001', 'body', '/other').length, 1);
  assert.equal(allowed.scanText('csrf-canary-0001', 'log', '/form').length, 1);
});

test('a scanner that could not find anything is refused', () => {
  const canary = { label: 'a', value: 'long-enough-canary' };
  const allow = { label: 'a', surface: 'body', source: '/', reason: 'because it is meant' } as const;
  assert.throws(() => new LeakScanner({ canaries: [] }), RangeError);
  assert.throws(() => new LeakScanner({ canaries: [{ label: 'a', value: 'short' }] }), RangeError);
  assert.throws(() => new LeakScanner({ canaries: [canary, canary] }), RangeError);
  assert.throws(() => new LeakScanner({ canaries: [canary], allow: [{ ...allow, reason: 'ok' }] }), RangeError);
  assert.throws(() => new LeakScanner({ canaries: [canary], allow: [{ ...allow, label: 'b' }] }), RangeError);
});
