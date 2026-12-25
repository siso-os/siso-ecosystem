import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLIENTS, REFLEX_FONTS, ROOT, loadBrand, parseBrand } from '../src/brand.ts'
import { LeakError } from '../src/leak.ts'
import { renderDeck, validateBrief } from '../showcase/render-deck.ts'
import { FICTIONAL_CREATOR, SAMPLES, creatorList } from './helpers.ts'
import { must } from '../src/must.ts'

const example = () => JSON.parse(readFileSync(join(ROOT, 'showcase/examples/acme-v3-stack.json'), 'utf8'))
const acme = loadBrand('acme')
const COMPONENTS = ['KpiStrip', 'EditorialCard', 'BeforeAfterBar', 'RankedBars', 'Sparkline', 'PhoneFrame']
const count = (s: string, needle: string) => s.split(needle).length - 1

test('example brief renders a standalone page and an html_render fragment with every component', () => {
  const { page, fragment } = renderDeck(example(), acme, { creatorHashes: [creatorList()] })
  assert.match(page, /^<!doctype html>\n<html lang="en">/)
  assert.match(page, /<meta name="viewport" content="width=device-width, initial-scale=1">/)
  assert.ok(page.trimEnd().endsWith('</html>'))
  assert.match(fragment, /^<section class="cyto-deck" data-brand="acme" data-deck="v3-stack"/)
  assert.ok(!/<(?:html|body|head)[\s>]|<!doctype/i.test(fragment), 'fragment must not carry document tags')
  for (const c of COMPONENTS) assert.ok(fragment.includes(`data-component="${c}"`), `${c} missing`)
  assert.equal(count(fragment, 'data-component="EditorialCard"'), 6) // one card per point
  assert.equal(count(fragment, 'data-component=&quot;EditorialCard&quot;'), 1) // card 4 again, escaped in the phone srcdoc
  assert.ok(page.includes(fragment))
})

test('the phone frame previews the chosen card, self-contained and sandboxed', () => {
  const { fragment } = renderDeck(example(), acme)
  const srcdoc = fragment.match(/srcdoc="([^"]*)" sandbox=""/)
  assert.ok(srcdoc, 'phone srcdoc missing')
  assert.match(must(srcdoc[1]), /id=&quot;point-4&quot;/)
  assert.match(must(srcdoc[1]), /Point 4/)
})

test('rendered decks hold the design bar: no slop patterns, no scripts, no network', () => {
  for (const slug of CLIENTS) {
    const { page } = renderDeck(example(), loadBrand(slug))
    const css = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
    assert.doesNotMatch(css, /border-(left|right)\s*:\s*(?!0\b)(?:[2-9]|\d{2,}|1\.\d*[1-9])\s*px/, `${slug}: side-stripe border`)
    assert.doesNotMatch(css, /background-clip\s*:\s*text/, `${slug}: gradient text`)
    assert.doesNotMatch(css, /backdrop-filter/, `${slug}: glassmorphism`)
    assert.doesNotMatch(css, /gradient\(/, `${slug}: decorative gradient`)
    assert.doesNotMatch(css, /#(000|fff)(000|fff)?\b/i, `${slug}: pure black or white`)
    assert.doesNotMatch(css, /bounce|elastic/i)
    assert.match(css, /prefers-reduced-motion:reduce/)
    const fams = css.match(/--display:([^;]+);--body:([^;]+);/)
    assert.ok(fams)
    for (const stack of [must(fams[1]), must(fams[2])]) {
      const first = must(stack.split(',')[0]).trim().replace(/"/g, '').toLowerCase()
      assert.ok(!REFLEX_FONTS.includes(first), `${slug}: reflex font ${first}`)
    }
    assert.doesNotMatch(page, /\p{Extended_Pictographic}/u, `${slug}: emoji`)
    assert.doesNotMatch(page, /<script/i, `${slug}: script`)
    assert.doesNotMatch(page, /(?:src|href)="https?:/, `${slug}: external fetch`)
    assert.match(page, /Not checked/)
  }
})

test('a secret anywhere in the brief refuses the whole deck, redacted', () => {
  for (const sample of [SAMPLES.github, SAMPLES.aws, SAMPLES.jwt, SAMPLES.assigned]) {
    const b = example(); b.cards[2].agents += ` ${sample}`
    assert.throws(() => renderDeck(b, acme), (e: unknown) => {
      assert.ok(e instanceof LeakError, String(e))
      assert.match(e.message, /refused: deck "v3-stack" holds \d+ leak finding\(s\): secret\//)
      assert.ok(!e.message.includes(sample))
      return true
    })
  }
})

test('an email, a phone number or a real creator name refuses the deck', () => {
  const withEmail = example(); withEmail.kpis[0].note = `ask ${SAMPLES.email}`
  assert.throws(() => renderDeck(withEmail, acme), /email\/email/)
  const withPhone = example(); withPhone.unchecked.push(`call ${SAMPLES.phoneNanp}`)
  assert.throws(() => renderDeck(withPhone, acme), /phone\/nanp/)
  const withCreator = example(); withCreator.ranked.items[0].label = FICTIONAL_CREATOR
  assert.throws(() => renderDeck(withCreator, acme, { creatorHashes: [creatorList()] }), /creator\/creator-hash/)
  assert.doesNotThrow(() => renderDeck(withCreator, acme)) // the name is only known through the hash list
})

test('a card with no baseline refuses the deck', () => {
  const b = example(); delete b.cards[1].stat.before
  assert.throws(() => renderDeck(b, acme), /cards\[1\]: BeforeAfterBar "Boot guide size": refused, no baseline/)
  const c = example(); delete c.cards[0].stat
  assert.throws(() => renderDeck(c, acme), /cards\[0\]\.stat: required, with a before \(baseline\) value/)
})

test('validateBrief names every problem', () => {
  const e = validateBrief({ slug: 'Bad Slug', date: '10 Dec', cards: [], unchecked: [], extra: 1, phone: { caption: 'x' } }).join('\n')
  for (const s of ['unknown key "extra"', 'missing "title"', 'slug:', 'date: YYYY-MM-DD', 'cards: 1-12', 'unchecked:', 'phone:']) {
    assert.ok(e.includes(s), s)
  }
  const b = example(); b.phone.card = 9
  assert.match(validateBrief(b).join('\n'), /phone\.card/)
})

test('brand drives the theme default and locale', () => {
  const dark = renderDeck(example(), acme).fragment
  assert.match(dark, /id="cyto-t-dark" value="dark" checked/)
  const base = loadBrand('acme')
  const viBrand = parseBrand({ ...base, theme: 'light', audience: { ...base.audience, locale: 'vi-VN' } })
  const vi = renderDeck(example(), viBrand)
  assert.match(vi.page, /<html lang="vi-VN">/)
  assert.match(vi.fragment, /id="cyto-t-light" value="light" checked/)
  assert.match(vi.fragment, /1\.440/) // vi-VN thousands separator
})
