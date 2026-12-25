import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLIENTS, ROOT, contrast, loadBrand, parseBrand, validateBrand } from '../src/brand.ts'
import { FICTIONAL_CREATOR, SAMPLES, creatorList } from './helpers.ts'

const raw = (slug: string) => JSON.parse(readFileSync(join(ROOT, 'clients', slug, 'brand.json'), 'utf8'))
const acme = () => raw('acme')
const errs = (v: unknown, opts = {}) => validateBrand(v, opts).join('\n')

test('all client brands load and pass the schema, contrast and privacy gate', () => {
  for (const slug of CLIENTS) {
    const b = loadBrand(slug, { creatorHashes: [creatorList()] })
    assert.equal(b.slug, slug)
    assert.equal(b.tone.length, 3)
  }
})

test('contrast() matches WCAG reference values', () => {
  assert.equal(Math.round(contrast('#000000', '#ffffff') * 10) / 10, 21)
  assert.equal(contrast('#777777', '#777777'), 1)
})

test('schema refuses missing and unknown keys', () => {
  const b = acme(); delete b.radius; b.logoUrl = 'x'
  const e = errs(b)
  assert.match(e, /missing "radius"/)
  assert.match(e, /unknown key "logoUrl"/)
})

test('schema refuses pure black/white, low contrast, reflex fonts, one family, dead tone words', () => {
  const b = acme()
  b.colors.light.bg = '#ffffff'
  b.colors.dark.muted = '#3a3128'
  b.fonts.display = '"Inter", sans-serif'
  b.tone = ['modern', 'exact', 'unhurried']
  const e = errs(b)
  assert.match(e, /colors\.light\.bg: pure #ffffff is banned/)
  assert.match(e, /colors\.dark: muted on bg contrast/)
  assert.match(e, /fonts\.display: "inter" is a reflex font/)
  assert.match(e, /tone: "modern" is a dead word/)
  const one = acme(); one.fonts.body = one.fonts.display
  assert.match(errs(one), /pair two families/)
})

test('schema refuses CSS injection through a font stack', () => {
  const b = acme(); b.fonts.body = 'Georgia; } body { display:none } serif'
  assert.match(errs(b), /fonts\.body: use plain names/)
})

test('privacy gate refuses an email, a phone number and a secret anywhere in the profile', () => {
  for (const [field, value, kind] of [
    ['contact', SAMPLES.email, 'email'],
    ['contact', SAMPLES.phoneE164, 'phone'],
    ['contact', SAMPLES.phoneVn, 'phone'],
  ] as const) {
    const b = acme(); b[field] = value
    assert.match(errs(b), new RegExp(`privacy: ${kind}/`), `${kind} in ${field} was not refused`)
  }
  const s = acme(); s.do = [...s.do, `deploy with ${SAMPLES.github}`]
  assert.match(errs(s), /privacy: secret\/github-token/)
  const p = acme(); p.audience.partner = `Talk to ${SAMPLES.email}`
  assert.match(errs(p), /privacy: email\/email/)
})

test('privacy gate refuses a real creator name by hash and never echoes it', () => {
  const b = acme(); b.do = [...b.do, `Feature ${FICTIONAL_CREATOR} on the cover`]
  const e = errs(b, { creatorHashes: [creatorList()] })
  assert.match(e, /privacy: creator\/creator-hash/)
  assert.doesNotMatch(e, /quillmoss|vantrell/i)
})

test('privacy errors are redacted, never the full value', () => {
  const b = acme(); b.contact = SAMPLES.email
  assert.ok(!errs(b).includes(SAMPLES.email))
})

test('parseBrand throws with every reason; loadBrand refuses an unknown client', () => {
  assert.throws(() => parseBrand({}), /invalid brand:[\s\S]*missing "slug"[\s\S]*missing "colors"/)
  assert.throws(() => loadBrand('nosuchbrand'), /unknown brand "nosuchbrand"/)
})
