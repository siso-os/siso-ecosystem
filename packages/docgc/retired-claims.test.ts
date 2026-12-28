import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { checkQuantityLeaks, findNearDuplicates, scanHashedBanList, scanRetiredClaims, validateRetiredClaimsSchema } from './index.ts';

const memory = {
  id: 'memory',
  pattern: '\\b12\\s*GB\\b',
  reason: 'The server now has 24 GB.',
  receipt: 'hardware.md#upgrade',
  catch: ['12 gb installed', 'RAM is 12GB'],
  pass: ['24 GB installed', '112 GB'],
  allowed: { 'history.md': 1 },
};

test('a validated rule retains the evidence and both sets of fixtures', () => {
  assert.deepEqual(validateRetiredClaimsSchema({ claims: [memory] }), [memory]);
  assert.deepEqual(validateRetiredClaimsSchema({ claims: [] }), []);
});

test('rejects malformed documents, duplicate ids, missing evidence and invalid expressions', () => {
  for (const doc of [null, {}, { claims: {} }, { claims: [null] }, { claims: [memory, memory] }]) {
    assert.throws(() => validateRetiredClaimsSchema(doc), TypeError);
  }
  for (const key of ['id', 'pattern', 'reason', 'receipt', 'catch', 'pass']) {
    for (const bad of [undefined, ' ', [], [null]]) {
      assert.throws(() => validateRetiredClaimsSchema({ claims: [{ ...memory, [key]: bad }] }), new RegExp(key));
    }
  }
  assert.throws(() => validateRetiredClaimsSchema({ claims: [{ ...memory, pattern: '[' }] }), /memory\.pattern/);
});

test('every sample must agree with the rule, even when earlier samples succeed', () => {
  const misses = { ...memory, catch: [...memory.catch, '24 GB'] };
  const broad = { ...memory, pattern: '12\\s*GB' };
  assert.throws(() => validateRetiredClaimsSchema({ claims: [misses] }), /memory\.catch\[2\]/);
  assert.throws(() => validateRetiredClaimsSchema({ claims: [broad] }), /memory\.pass\[1\]/);
  assert.throws(() => scanRetiredClaims([misses], {}), /memory\.catch/);
});

test('invalid caps cannot silently disable a gate', () => {
  for (const allowed of [null, [], { '': 1 }, { a: -1 }, { a: 0.5 }, { a: '1' }, { a: Infinity }]) {
    assert.throws(() => validateRetiredClaimsSchema({ claims: [{ ...memory, allowed }] }), /allowed/);
  }
});

test('counts all occurrences and scopes allowances by exact path and claim id', () => {
  const endpoint = {
    id: 'route', pattern: '/old', reason: 'Use /new.', receipt: 'routes.md', catch: ['/old'], pass: ['/new'],
  };
  assert.deepEqual(scanRetiredClaims([memory], { 'history.md': '12GB', 'now.md': '24 GB' }), []);
  assert.deepEqual(scanRetiredClaims([memory, endpoint], {
    'history.md': '12GB and 12 gb\n12 GB /old',
    'other/history.md': '12 GB',
  }), [
    { code: 'retired-claim', id: 'memory', file: 'history.md', actual: 3, allowed: 1 },
    { code: 'retired-claim', id: 'memory', file: 'other/history.md', actual: 1, allowed: 0 },
    { code: 'retired-claim', id: 'route', file: 'history.md', actual: 1, allowed: 0 },
  ]);
});

test('a reduced count and a deleted file both leave stale caps', () => {
  const rule = { ...memory, allowed: { 'history.md': 2, 'gone.md': 1, 'ok.md': 0 } };
  assert.deepEqual(scanRetiredClaims([rule], { 'history.md': '12 GB', 'ok.md': '' }), [
    { code: 'stale-cap', id: 'memory', file: 'history.md', actual: 1, allowed: 2 },
    { code: 'stale-cap', id: 'memory', file: 'gone.md', actual: 0, allowed: 1 },
  ]);
});

test('only quoted numeric values from the metrics pass, including zero and signed decimals', () => {
  const summary = '1,200 jobs in 4.5s, 0 failures. Cost $1,250.50, change −2.5%.';
  assert.deepEqual(checkQuantityLeaks(summary, new Set([1200, 4.5, 0, 1250.5, -2.5])), []);
  assert.deepEqual(checkQuantityLeaks(summary, [120, 4, 0, 1250, 2.5]), [
    { line: 1, claim: '1,200', value: 1200 }, { line: 1, claim: '4.5s', value: 4.5 },
    { line: 1, claim: '$1,250.50', value: 1250.5 }, { line: 1, claim: '−2.5%', value: -2.5 },
  ]);
});

test('flags a hand-edited metric and each unverified part of a duration or range', () => {
  assert.deepEqual(checkQuantityLeaks('Actual **90%**\nDraft **91%**, 2h30m and 5-8 ms.', [90, 2, 5]), [
    { line: 2, claim: '91%', value: 91 }, { line: 2, claim: '30m', value: 30 }, { line: 2, claim: '8 ms', value: 8 },
  ]);
});

test('checks link labels but ignores link targets, code, identifiers and list markers', () => {
  const markdown = [
    '1. [7 jobs](reports/99.md) on v2', '~~~js', 'const n = 47', '~~~',
    '2. `42` or https://example.invalid/82 — 13 jobs',
  ].join('\n');
  assert.deepEqual(checkQuantityLeaks(markdown, [7]), [{ line: 5, claim: '13', value: 13 }]);
});

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

test('the ban list and findings contain digests only, including overlapping multiword hits', () => {
  const tokens = ['silver', 'maple', 'grove'];
  const hashes = [digest('maple'), digest(tokens.slice(0, 2).join(' ')), digest(tokens.join(' '))];
  const text = 'ＳＩＬＶＥＲ-Maple\nGrove, maple.';
  assert.deepEqual(scanHashedBanList(text, new Set(hashes.map((hash) => hash.toUpperCase()))), hashes);
  assert.deepEqual(scanHashedBanList('silver maples grove', hashes), []);
  assert.deepEqual(scanHashedBanList(text, []), []);
});

test('supports longer phrases with an explicit bound and rejects malformed lists', () => {
  const phrase = 'one two three four';
  const hashes = [digest(phrase)];
  assert.deepEqual(scanHashedBanList(phrase, hashes, 4), hashes);
  assert.throws(() => scanHashedBanList(phrase, ['bad']), /digest/);
  assert.throws(() => scanHashedBanList(phrase, hashes, 0), /maxWords/);
});

test('three shared shingles out of five meet the default Jaccard threshold exactly', () => {
  const entries = ['Open the main menu and save', 'open the main menu and close', 'check the results'];
  assert.deepEqual(findNearDuplicates(entries), [{ left: 0, right: 1, similarity: 0.6 }]);
  assert.deepEqual(findNearDuplicates(entries, 0.61), []);
  for (const bad of [NaN, -0.01, 1.01]) assert.throws(() => findNearDuplicates(entries, bad), RangeError);
});

test('uses distinct normalized shingles, skips short entries and emits each pair once', () => {
  assert.deepEqual(findNearDuplicates(['a a a a', '', 'a a', 'a a', 'A, A! a', 'a a a'], 1), [
    { left: 0, right: 4, similarity: 1 }, { left: 0, right: 5, similarity: 1 }, { left: 4, right: 5, similarity: 1 },
  ]);
});
