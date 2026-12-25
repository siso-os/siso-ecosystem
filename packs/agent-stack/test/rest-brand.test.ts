// Every brand rule, by its exact message.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contrast, loadBrand, parseBrand, REFLEX_FONTS, ROOT, validateBrand, type Brand } from '../src/brand.ts'

// A brand a test may break: every leaf takes any value, and the nesting stays typed.
type Loose<T> = { [K in keyof T]: T[K] extends string | number | string[] ? unknown : Loose<T[K]> }
const acme = (): Loose<Brand> => JSON.parse(readFileSync(join(ROOT, 'clients/acme/brand.json'), 'utf8'))
const errors = (change: (b: Loose<Brand>) => void) => { const b = acme(); change(b); return validateBrand(b) }

test('the valid brand passes and non-objects are refused', () => {
  assert.deepEqual(validateBrand(acme()), [])
  assert.deepEqual(loadBrand('acme'), acme())
  assert.deepEqual(parseBrand(acme()), acme())
  for (const v of [null, [], 'x', 1]) assert.deepEqual(validateBrand(v), ['brand: must be a JSON object'])
  assert.throws(() => parseBrand(null), { message: 'invalid brand:\n  - brand: must be a JSON object' })
  assert.throws(() => loadBrand('other'), { message: 'unknown brand "other" (acme|siso)' })
})

test('unknown and missing keys are named at every level', () => {
  for (const [where, at] of [['brand', (b: Loose<Brand>) => b], ['colors', (b: Loose<Brand>) => b.colors], ['colors.light', (b: Loose<Brand>) =>
    b.colors.light],
    ['colors.dark', (b: Loose<Brand>) => b.colors.dark], ['fonts', (b: Loose<Brand>) => b.fonts], ['audience', (b: Loose<Brand>) => b.audience]] as const) {
    assert.deepEqual(errors((b) => { Object.assign(at(b), { extra: 'x' }) }), [`${where}: unknown key "extra"`], where)
  }
  assert.ok(errors((b) => { Reflect.deleteProperty(b, 'contact') }).includes('brand: missing "contact"'))
  assert.ok(errors((b) => { Reflect.deleteProperty(b.colors, 'dark') }).includes('colors: missing "dark"'))
  assert.ok(errors((b) => { Reflect.deleteProperty(b.colors.light, 'line') }).includes('colors.light: missing "line"'))
  assert.ok(errors((b) => { Reflect.deleteProperty(b.fonts, 'body') }).includes('fonts: missing "body"'))
  assert.ok(errors((b) => { Reflect.deleteProperty(b.audience, 'partner') }).includes('audience: missing "partner"'))
})

test('field rules give one exact message each', () => {
  const one = (change: (b: Loose<Brand>) => void, message: string) => assert.deepEqual(errors(change), [message])
  const none = (change: (b: Loose<Brand>) => void) => assert.deepEqual(errors(change), [])
  for (const slug of ['A', 'a', '1ab', 'a_b', `a${'b'.repeat(31)}`, 3]) one((b) => { b.slug = slug }, 'slug: lowercase a-z0-9-')
  none((b) => { b.slug = `a${'b'.repeat(30)}` })
  for (const name of ['', '  ', 'n'.repeat(41), 4]) one((b) => { b.name = name }, 'name: 1-40 chars')
  none((b) => { b.name = 'n'.repeat(40) })
  one((b) => { b.theme = 'blue' }, 'theme: "light" or "dark", derived from audience context')
  none((b) => { b.theme = 'light' })
  none((b) => { b.theme = 'dark' })
  one((b) => { Object.assign(b, { colors: [] }) }, 'colors: must be an object')
  one((b) => { Object.assign(b.colors, { light: 'x' }) }, 'colors.light: must be an object')
  one((b) => { Object.assign(b, { fonts: null }) }, 'fonts: must be an object')
  one((b) => { Object.assign(b, { audience: 'x' }) }, 'audience: must be an object')
  one((b) => { b.audience.partner = ' ' }, 'audience.partner: a role, never a person')
  one((b) => { b.audience.context = 'c'.repeat(201) }, 'audience.context: when and where they read it')
  for (const locale of ['EN', 'eng', 'en-us', 'xen', 'en-USA', 1]) one((b) => { b.audience.locale = locale }, 'audience.locale: BCP 47, e.g. en or vi-VN')
  none((b) => { b.audience.locale = 'vi-VN' })
  none((b) => { b.audience.locale = 'en' })
  for (const radius of [-1, 25, 1.5, '4']) one((b) => { b.radius = radius }, 'radius: integer px 0-24')
  none((b) => { b.radius = 0 })
  none((b) => { b.radius = 24 })
  for (const tone of ['abc', ['a', 'b'], ['a', 'b', 'c', 'd'], ['a', 'b', 't'.repeat(25)], ['a', 'b', 3]]) one((b) => { b.tone = tone },
    'tone: exactly 3 words')
  none((b) => { b.tone = ['a', 'b', 't'.repeat(24)] })
  one((b) => { b.tone = ['warm', 'Sleek', 'plain'] }, 'tone: "Sleek" is a dead word')
  for (const word of ['modern', 'elegant', 'clean', 'sleek', 'innovative', 'cutting-edge', 'seamless']) {
    one((b) => { b.tone = ['warm', word, 'plain'] }, `tone: "${word}" is a dead word`)
  }
  for (const key of ['do', 'dont'] as const) {
    for (const list of ['x', ['a'], ['a', ''], ['a', 'r'.repeat(161)]]) one((b) => { b[key] = list }, `${key}: 2+ short rules`)
    none((b) => { b[key] = ['a', 'r'.repeat(160)] })
  }
  one((b) => { b.contact = 'c'.repeat(81) }, 'contact: a generic role only')
  none((b) => { b.contact = 'c'.repeat(80) })
})

test('colour rules', () => {
  const hex = 'must be lowercase #rrggbb'
  for (const bad of ['#ABCDEF', '#abc', 'x#abcdef', '#abcdef0', 5]) assert.deepEqual(errors((b) => { b.colors.dark.line = bad }), [`colors.dark.line: ${hex}`])
  for (const pure of ['#000000', '#ffffff']) {
    assert.deepEqual(errors((b) => { b.colors.light.line = pure }), [`colors.light.line: pure ${pure} is banned; tint it toward the brand hue`])
  }
  const flat = errors((b) => { for (const k of ['bg', 'surface', 'fg', 'muted', 'accent'] as const) b.colors.light[k] = '#777777' })
  assert.deepEqual(flat, ['fg on bg contrast 1.00 < 7', 'fg on surface contrast 1.00 < 7', 'muted on bg contrast 1.00 < 4.5',
    'muted on surface contrast 1.00 < 4.5', 'accent on bg contrast 1.00 < 3'].map((m) => `colors.light: ${m}`))
  assert.equal(contrast('#000000', '#ffffff'), 21)
  assert.equal(contrast('#ffffff', '#000000'), 21)
  assert.equal(contrast('#0a0a0a', '#000000').toFixed(6), ((10 / 255 / 12.92 + 0.05) / 0.05).toFixed(6))
  const channel = (v: number) => ((v / 255 + 0.055) / 1.055) ** 2.4
  for (const [color, weight] of [['#800000', 0.2126], ['#008000', 0.7152], ['#000080', 0.0722]] as const) {
    assert.equal(contrast(color, '#000000').toFixed(9), ((weight * channel(128) + 0.05) / 0.05).toFixed(9), color)
  }
})

test('font stack rules', () => {
  const fonts = (display: unknown) => errors((b) => { b.fonts.display = display })
  assert.deepEqual(fonts(''), ['fonts.display: a CSS font stack'])
  assert.deepEqual(fonts(7), ['fonts.display: a CSS font stack'])
  assert.deepEqual(fonts(' "Inter" , serif'), ['fonts.display: "inter" is a reflex font; look further'])
  assert.deepEqual(fonts('Alpha, Inter, serif'), [])
  for (const family of REFLEX_FONTS) assert.ok(fonts(`${family}, serif`).some((e) => e.includes('reflex font')), family)
  for (const tail of ['serif', 'sans-serif', 'monospace']) assert.deepEqual(fonts(`Alpha, ${tail}`), [])
  assert.deepEqual(fonts('Alpha, Beta'), ['fonts.display: end the stack with a generic family'])
  assert.deepEqual(fonts('serif, Beta'), ['fonts.display: end the stack with a generic family'])
  for (const bad of ['A<b, serif', 'A;b, serif', 'A{, serif', 'A\\, serif', "A'b, serif", '"Alpha, serif']) {
    assert.deepEqual(fonts(bad), ['fonts.display: use plain names and paired double quotes only'], bad)
  }
  assert.deepEqual(fonts('"Alpha Beta", serif'), [])
  assert.deepEqual(errors((b) => { b.fonts.display = b.fonts.body }), ['fonts: pair two families, not one'])
})

test('a leak anywhere in the brand is reported', () => {
  const mail = ['a', 'example.com'].join('@')
  assert.deepEqual(errors((b) => { b.do = ['ok', mail] }), ['privacy: email/email a@e…[13 chars]'])
})
