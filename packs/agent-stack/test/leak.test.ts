import test from 'node:test'
import assert from 'node:assert/strict'
import { CHECK_COUNT, LeakError, assertNoLeaks, scanForLeaks, tokens } from '../src/leak.ts'
import { FICTIONAL_CREATOR, SAMPLES, creatorList } from './helpers.ts'

const EXPECT: Record<keyof typeof SAMPLES, string> = {
  email: 'email/email', phoneE164: 'phone/e164', phoneVn: 'phone/vn-mobile', phoneNanp: 'phone/nanp',
  github: 'secret/github-token', aws: 'secret/aws-key', sk: 'secret/api-key-sk', jwt: 'secret/jwt',
  pem: 'secret/private-key', assigned: 'secret/assigned-secret', urlCreds: 'secret/url-credentials',
  credPath: 'credential-path/credential-path',
}

for (const [name, sample] of Object.entries(SAMPLES) as Array<[keyof typeof SAMPLES, string]>) {
  test(`scanner catches ${name} and redacts it`, () => {
    const found = scanForLeaks(`line before\n${sample}\nline after`)
    assert.ok(found.some((f) => `${f.kind}/${f.rule}` === EXPECT[name]), `${name}: ${JSON.stringify(found)}`)
    for (const f of found) assert.ok(!f.sample.includes(sample), 'a finding echoed the full value')
  })
}

test('scanner stays quiet on ordinary deck text, numbers, dates and CSS', () => {
  const text = '1,440 → 24 lines/day; 7,403 B; 2026-12-10; @media (prefers-color-scheme:dark){.a{color:#15120e}} ' +
    'git log --first-parent acme/v2 at d9d9e929d5; viewBox="0 0 320 72"; 390 × 844; MB/day; v22.23.3'
  assert.deepEqual(scanForLeaks(text), [])
})

test('creator names match by salted hash, as single tokens and as joined pairs', () => {
  const list = [creatorList()]
  assert.equal(scanForLeaks(`cover: ${FICTIONAL_CREATOR}`, { creatorHashes: list }).length, 2)
  assert.equal(scanForLeaks('quillmoss-art-1a2b', { creatorHashes: list }).length, 1)
  assert.equal(scanForLeaks('drill-creator only', { creatorHashes: list }).length, 0)
  assert.deepEqual(tokens('Quill-Moss 42'), ['quill', 'moss', '42'])
})

test('assertNoLeaks throws a LeakError naming kinds, never values', () => {
  assert.throws(() => assertNoLeaks('deck', `mail ${SAMPLES.email}`), (e: unknown) => {
    assert.ok(e instanceof LeakError)
    assert.match(e.message, /refused: deck holds 1 leak finding\(s\): email\/email/)
    assert.ok(!e.message.includes(SAMPLES.email))
    return true
  })
})

test('CHECK_COUNT counts the pattern rules plus the creator check', () => {
  assert.equal(CHECK_COUNT, 15)
})
