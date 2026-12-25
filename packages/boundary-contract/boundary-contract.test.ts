import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OWNER_CLASSES, assertBoundary, checkBoundary, checkBoundaryRemedies, checkNoShadowParsers, checkSanitizer, checkUserSafeCopy, retryClaim,
  type AlertKind, type UiRemedy,
} from './index.ts';

const CATALOG: readonly AlertKind[] = [
  { kind: 'sync-delayed', ownerClass: 'auto-retry' },
  { kind: 'key-refused', ownerClass: 'user' },
  { kind: 'account-locked', ownerClass: 'security' },
  { kind: 'review-needed', ownerClass: 'human' },
  { kind: 'message-unsure', ownerClass: 'one-shot' },
];
const REMEDIES: Readonly<Record<string, UiRemedy>> = {
  'sync-delayed': { copy: 'This is taking longer than usual. The server retries every few minutes.' },
  'key-refused': { copy: 'Your key was not accepted.', action: 'Paste a new key' },
  'account-locked': { copy: 'We locked your account to keep it safe.', action: 'Confirm it is you' },
  'review-needed': { copy: 'Someone on our team is looking at this.' },
  'message-unsure': { copy: 'We could not confirm that this was sent. We will not retry it.', action: 'Check the conversation' },
};
const resolve = (kind: string): UiRemedy | null => REMEDIES[kind] ?? null;
const but = (kind: string, r: UiRemedy) => (k: string): UiRemedy | null => (k === kind ? r : resolve(k));
const rules = (found: readonly { rule: string; where: string }[]): string[] => found.map((f) => `${f.rule} ${f.where}`);

test('a screen that is honest about every kind passes, and the helper is five lines for a client', () => {
  const boundary = {
    catalog: CATALOG, resolve, sanitize: () => 'Something went wrong. Please contact support.',
    sources: { files: [{ path: 'remedies.ts', text: 'export {}' }], owners: ['remedies.ts'] },
  };
  assertBoundary(boundary);
  assert.deepEqual(checkBoundary(boundary), []);
});

test('planted: each owner class but auto-retry is refused every way of saying that it fixes itself', () => {
  const lies = ['The server retries.', 'Please wait a minute.',
    'We will try again shortly.', 'Retrying automatically…', 'No action needed.', 'The server\u00A0re\u00ADtries this.',
    'It will reconnect on its own.', 'We\u2019ll retry.', 'Nothing to do here.', 'Don\'t worry, the server retries.'];
  for (const ownerClass of OWNER_CLASSES) {
    for (const copy of lies) {
      const found = checkBoundaryRemedies([{ kind: 'k', ownerClass }], (k) => (k === 'k' ? { copy } : null));
      assert.deepEqual(rules(found), ownerClass === 'auto-retry' ? [] : ['false-retry k'], `${ownerClass}: ${copy}`);
    }
  }
  assert.deepEqual(rules(checkBoundaryRemedies(CATALOG, but('key-refused', { copy: 'Not accepted.', action: 'Wait a moment' }))), ['false-retry key-refused']);
});

test('copy that denies a retry, or asks the user to try again, claims nothing', () => {
  for (const copy of ['We will not retry this.', 'This won’t retry automatically.', 'It never retries on its own.', 'Fix the key, then try again.',
    'Retry', 'Sign in again to continue.', 'We cannot retry this for you.']) assert.equal(retryClaim(copy), null, copy);
});

test('planted: a kind with no remedy, a default branch, a throw and an empty text are all missing', () => {
  const cases: readonly ((k: string) => UiRemedy | null)[] = [
    (k) => (k === 'review-needed' ? null : resolve(k)),
    (k) => (k === 'review-needed' ? resolve(k) && { copy: 'Problem: review-needed' } : resolve(k) ?? { copy: `Problem: ${k}` }),
    (k) => { if (k === 'review-needed') throw new Error('no'); return resolve(k); },
    but('review-needed', { copy: ' \u200B ' }),
  ];
  for (const r of cases) assert.deepEqual(rules(checkBoundaryRemedies(CATALOG, r)), ['missing review-needed']);
});

test('an empty check is a finding, and so are a kind named twice and an owner class nobody knows', () => {
  assert.deepEqual(rules(checkBoundaryRemedies([], resolve)), ['empty catalog']);
  assert.deepEqual(rules(checkSanitizer((s) => s, [])), ['empty sanitizer']);
  const [first] = CATALOG;
  assert.ok(first);
  assert.deepEqual(rules(checkBoundaryRemedies([first, first], resolve)), ['catalog sync-delayed']);
  const parsed = JSON.parse('[{"kind":"key-refused","ownerClass":"robot"}]') as AlertKind[];
  assert.deepEqual(rules(checkBoundaryRemedies(parsed, resolve)), ['catalog key-refused']);
});

test('planted: what a user must not read is named', () => {
  const leaks: readonly (readonly [string, RegExp])[] = [
    ['See https://example.com/x', /address/], ['Open api.example.com/v1/items', /address/], ['Could not reach 192.0.2.7', /address/],
    ['Failed\n at send (/app/src/a.ts:1:2)', /stack trace/], ['Cannot open /var/data/x', /file path/], ['HTTP 502', /HTTP code/],
    ['Error code: 403', /HTTP code/],
    ['404 Not Found', /HTTP code/], ['TypeError: x', /error name/], ['ECONNRESET', /error name/], ['Hello undefined', /error name/],
    ['The web socket closed', /internal word/], ['Bad payload', /internal word/],
  ];
  for (const [copy, names] of leaks) assert.match(checkUserSafeCopy(copy).join('; '), names, copy);
  assert.match(checkUserSafeCopy('The ingest-worker stopped', { jargon: ['Ingest-Worker'] }).join(), /ingest-worker/i);
});
test('plain sentences with numbers, dots and slashes are not accused', () => {
  for (const copy of ['You have 500 followers.', 'Enter code 481 in the app.', 'Upload a photo and/or a video.', 'Try again at 10:30.', 'Paid 12.50 on 24/12.',
    'Saved. Open Settings.']) assert.deepEqual(checkUserSafeCopy(copy), [], copy);
});

test('operators may read internal words, users may not', () => {
  const copy = { copy: 'The upstream refused the key: status 403' };
  const of = (audience: 'user' | 'operator') => checkBoundaryRemedies([{ kind: 'k', ownerClass: 'human', audience }], (k) => (k === 'k' ? copy : null));
  assert.deepEqual([rules(of('operator')), rules(of('user'))], [[], ['unsafe-copy k', 'unsafe-copy k']]);
});

test('planted: a sanitizer that passes text through leaks every raw sample, and one that returns nothing is caught too', () => {
  const samples = new Set(checkSanitizer((s) => s).map((f) => f.where));
  assert.equal(samples.size, 6);
  assert.ok(checkSanitizer(() => '').every((f) => f.rule === 'missing'));
});

test('planted: a screen that reads error text, or lists the kinds again, is a shadow parser; owners, comments and prose are not', () => {
  const files = [
    { path: 'server/parse.ts', text: "if (/rate/i.test(err.message)) kind = 'key-refused';" },
    { path: 'ui/guess.tsx', text: "const a = 1;\nif (error.message.toLowerCase().includes('rate')) wait();\nconst b = /x/.test(String(err?.message));" },
    { path: 'ui/again.ts', text: "const MAP = { 'key-refused': 1, 'account-locked': 2, \"review-needed\": 3 };" },
    {
      path: 'ui/fine.ts',
      text: "// error.message.includes('x') is what we do not do\nlog(error.message);\n"
        + "if (alert.kind === 'key-refused') focus();\nif (chat.message.includes('hi')) wave();",
    },
  ];
  const found = checkNoShadowParsers(files, CATALOG, { owners: ['server/parse.ts'] });
  assert.deepEqual(rules(found), ['shadow-parser ui/guess.tsx:2', 'shadow-parser ui/guess.tsx:3', 'shadow-parser ui/again.ts']);
  assert.deepEqual(rules(checkNoShadowParsers(files.slice(3), CATALOG, { owners: ['gone.ts'] })), ['catalog gone.ts']);
  assert.deepEqual(rules(checkNoShadowParsers([], CATALOG, { owners: [] })), ['empty files']);
});

test('the helper names every finding in one error', () => {
  const b = { catalog: CATALOG, resolve: but('account-locked', { copy: 'The server retries. HTTP 403' }), sanitize: (s: string): string => s };
  const names = /^boundary: \d+ wrong\n {2}false-retry account-locked: .*\n {2}unsafe-copy account-locked: /;
  assert.throws(() => { assertBoundary(b); }, (e: Error) => names.test(e.message)
    && e.message.split('\n').length === checkBoundary(b).length + 1);
});
