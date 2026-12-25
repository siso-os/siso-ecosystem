// Exact behaviour of the small shared modules: parse-json, report-error and leak.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { asArray, asRecord, isRecord, isStringArray, numberOr, parseJson, records, stringOr, strings, tryParseJson } from '../src/parse-json.ts'
import { reportError, reportUnlessMissing } from '../src/report-error.ts'
import { assertNoLeaks, CHECK_COUNT, DEFAULT_SALT, hashToken, LeakError, loadCreatorHashes, scanForLeaks, tokens } from '../src/leak.ts'
import { capture, tmp } from './rest-capture.ts'
import { SAMPLES } from './helpers.ts'

test('parse-json guards narrow exactly', () => {
  assert.deepEqual(parseJson('{"a":1}'), { a: 1 })
  assert.throws(() => parseJson('nope'), SyntaxError)
  assert.equal(tryParseJson('nope'), undefined)
  assert.equal(tryParseJson('3'), 3)
  assert.throws(() => Reflect.apply(tryParseJson, null, [{ toString() { throw new RangeError('boom') } }]), RangeError)
  assert.deepEqual([isRecord({}), isRecord([]), isRecord(null), isRecord('a'), isRecord(1)], [true, false, false, false, false])
  assert.deepEqual(asRecord({ a: 1 }), { a: 1 })
  assert.deepEqual([asRecord([1]), asRecord(null)], [{}, {}])
  assert.deepEqual([asArray([1, 2]), asArray('12'), asArray({})], [[1, 2], [], []])
  assert.deepEqual(records([{ a: 1 }, 2, null, [], { b: 2 }]), [{ a: 1 }, { b: 2 }])
  assert.deepEqual(strings(['a', 1, 'b', null]), ['a', 'b'])
  assert.deepEqual([isStringArray([]), isStringArray(['a']), isStringArray(['a', 1]), isStringArray('a')], [true, true, false, false])
  assert.deepEqual([stringOr('a', 'z'), stringOr(1, 'z'), stringOr(undefined, null)], ['a', 'z', null])
  assert.deepEqual([numberOr(0, 9), numberOr('1', 9), numberOr(undefined, null)], [0, 9, null])
})

test('report-error writes one stderr line, and stays silent only for missing files', () => {
  assert.equal(capture(() => reportError('op', new Error('bad'))).err, 'siso: op: bad\n')
  assert.equal(capture(() => reportError('op', 'plain')).err, 'siso: op: plain\n')
  assert.equal(capture(() => reportError('op', 'plain')).out, '')
  const coded = (code: string) => Object.assign(new Error(code), { code })
  assert.equal(capture(() => reportUnlessMissing('op', coded('ENOENT'))).err, '')
  assert.equal(capture(() => reportUnlessMissing('op', coded('ENOTDIR'))).err, '')
  assert.equal(capture(() => reportUnlessMissing('op', coded('EACCES'))).err, 'siso: op: EACCES\n')
  assert.equal(capture(() => reportUnlessMissing('op', new Error('no code'))).err, 'siso: op: no code\n')
  assert.equal(capture(() => reportUnlessMissing('op', { code: 'ENOENT' })).err, 'siso: op: [object Object]\n')
})

test('scanForLeaks names each rule, its position and a redacted sample', () => {
  const cases: Array<[string, string, string]> = [
    ['secret', 'private-key', SAMPLES.pem], ['secret', 'aws-key', SAMPLES.aws], ['secret', 'github-token', SAMPLES.github],
    ['secret', 'api-key-sk', SAMPLES.sk], ['secret', 'slack-token', ['xo', 'xb-', '1'.repeat(12)].join('')],
    ['secret', 'google-key', ['AI', 'za', 'b'.repeat(35)].join('')], ['secret', 'jwt', SAMPLES.jwt], ['secret', 'assigned-secret', SAMPLES.assigned],
    ['email', 'email', SAMPLES.email], ['phone', 'e164', SAMPLES.phoneE164], ['phone', 'nanp', SAMPLES.phoneNanp], ['phone', 'vn-mobile', SAMPLES.phoneVn],
  ]
  for (const [kind, rule, sample] of cases) {
    const hit = scanForLeaks(`x ${sample}`).find((f) => f.rule === rule)
    assert.deepEqual(hit, { kind, rule, index: 2, sample: `${sample.slice(0, 3)}…[${sample.length} chars]` }, rule)
    assert.equal(scanForLeaks(`x ${sample}`).filter((f) => f.rule === rule).length, 1, rule)
  }
  assert.deepEqual(scanForLeaks(SAMPLES.urlCreds).map((f) => f.rule).filter((r) => r === 'url-credentials'), ['url-credentials'])
  assert.deepEqual(scanForLeaks(['see .', 'ssh/id_', 'rsa'].join('')).map((f) => f.kind), ['credential-path'])
  assert.deepEqual(scanForLeaks(['cat .e', 'nv '].join('')), [{ kind: 'credential-path', rule: 'credential-path', index: 4, sample: '[redacted]' }])
  assert.deepEqual(scanForLeaks('nothing to see here'), [])
  assert.equal(CHECK_COUNT, 15)
})

test('creator hashes match single tokens and every bigram spelling', () => {
  assert.deepEqual(tokens('Ab-CD 9, ﬁ'), ['ab', 'cd', '9', 'fi'])
  assert.deepEqual(tokens('!!'), [])
  assert.equal(hashToken(DEFAULT_SALT, '  QuIll '), hashToken(DEFAULT_SALT, 'quill'))
  assert.match(hashToken('s', 'v'), /^[0-9a-f]{64}$/)
  const found = [{ kind: 'creator', rule: 'creator-hash', index: -1, sample: '[a real creator token]' }]
  for (const name of ['ann bee', 'ann-bee', 'annbee', 'bee']) {
    const list = { salt: 's', hashes: new Set([hashToken('s', name)]) }
    assert.deepEqual(scanForLeaks('by Ann Bee', { creatorHashes: [list] }), found, name)
    assert.deepEqual(scanForLeaks('by Cat Dog', { creatorHashes: [list] }), [], name)
  }
  assert.deepEqual(scanForLeaks('by Ann Bee', { creatorHashes: [] }), [])
})

test('loadCreatorHashes defaults the salt and refuses a malformed list', () => {
  const file = join(tmp(), 'h.json')
  const h = 'a'.repeat(64)
  writeFileSync(file, JSON.stringify({ hashes: [h] }))
  assert.deepEqual(loadCreatorHashes(file), { salt: DEFAULT_SALT, hashes: new Set([h]) })
  writeFileSync(file, JSON.stringify({ salt: 'mine', hashes: [h] }))
  assert.equal(loadCreatorHashes(file).salt, 'mine')
  for (const hashes of [undefined, h, [h, 'A'.repeat(64)], [`${h}a`], [`a${h}`], [1]]) {
    writeFileSync(file, JSON.stringify({ hashes }))
    assert.throws(() => loadCreatorHashes(file), { message: `creator hash list ${file}: expected { hashes: [sha256 hex, ...] }` })
  }
})

test('assertNoLeaks throws a redacted LeakError that lists each rule once', () => {
  assert.doesNotThrow(() => assertNoLeaks('deck', 'fine'))
  assert.throws(() => assertNoLeaks('deck', `${SAMPLES.email} ${SAMPLES.email} ${SAMPLES.aws}`), (e: unknown) => {
    assert.ok(e instanceof LeakError)
    assert.equal(e.name, 'LeakError')
    assert.equal(e.message, 'refused: deck holds 3 leak finding(s): secret/aws-key, email/email')
    assert.equal(e.findings.length, 3)
    return true
  })
})
