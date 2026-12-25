// Pins the showcase renderers: every refusal text, every branch of the markup, and the whole deck stylesheet.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Brand } from '../src/brand.ts'
import {
  BeforeAfterBar, EditorialCard, KpiStrip, PhoneFrame, RankedBars, Sparkline, deltaWords, esc, type BeforeAfter,
} from '../showcase/components.ts'
import { deckCss } from '../showcase/deck-css.ts'
import { renderDeck, validateBrief } from '../showcase/render-deck.ts'
import { assertGolden, golden } from './golden.ts'
import { must } from '../src/must.ts'

const stat: BeforeAfter = { label: 'Log <lines>', unit: 'lines/day', before: 1440, after: 24, better: 'lower', note: 'a "note"' }
const bad = <T>(base: T, patch: Record<string, unknown>): T => Object.assign({}, base, patch)
const message = (want: string) => ({ message: want })

const palette = (n: string) => ({ bg: `#${n}00001`, surface: `#${n}00002`, fg: `#${n}00003`, muted: `#${n}00004`, accent: `#${n}00005`, line: `#${n}00006` })
const brand: Brand = {
  slug: 'demo', name: 'Demo & Co', theme: 'light', colors: { light: palette('a'), dark: palette('d') },
  fonts: { display: '"Iowan Old Style", serif', body: '"Seravek", sans-serif' }, radius: 7,
  audience: { partner: 'Desk <lead>', context: 'phone', locale: 'en' }, tone: ['a', 'b', 'c'], do: ['x', 'y'], dont: ['x', 'y'], contact: 'desk',
}

test('esc replaces the five HTML characters and stringifies', () => {
  assert.equal(esc(`&<>"'a`), '&amp;&lt;&gt;&quot;&#39;a')
  assert.equal(esc(12), '12')
})

test('deltaWords: rounding under and over ten percent, direction and verdict', () => {
  const words = (before: number, after: number, better: 'lower' | 'higher') => deltaWords({ ...stat, before, after, better })
  assert.equal(words(1000, 1055, 'higher'), '5.5% higher (better)')
  assert.equal(words(1000, 945, 'higher'), '5.5% lower (worse)')
  assert.equal(words(1000, 1104, 'lower'), '10% higher (worse)')
  assert.equal(words(1000, 874, 'lower'), '13% lower (better)')
  assert.equal(words(0, 2.25, 'lower'), 'up from zero to 2.3 lines/day (worse)')
})

test('BeforeAfterBar names each refusal', () => {
  const at = (patch: Record<string, unknown>) => () => BeforeAfterBar(bad(stat, patch))
  assert.throws(() => BeforeAfterBar(undefined as never), message('BeforeAfterBar: props required'))
  assert.throws(() => BeforeAfterBar(5 as never), message('BeforeAfterBar: props required'))
  assert.throws(at({ label: '  ' }), message('BeforeAfterBar: label required'))
  assert.throws(at({ label: 4 }), message('BeforeAfterBar: label required'))
  assert.throws(at({ before: '1' }), message('BeforeAfterBar "Log <lines>": refused, no baseline (before) value'))
  assert.throws(at({ after: Number.NaN }), message('BeforeAfterBar "Log <lines>": refused, no after value'))
  assert.throws(at({ unit: '' }), message('BeforeAfterBar "Log <lines>": refused, no unit'))
  assert.throws(at({ before: -1 }), message('BeforeAfterBar "Log <lines>": values must be >= 0 on a shared zero axis'))
  assert.throws(at({ after: -1 }), message('BeforeAfterBar "Log <lines>": values must be >= 0 on a shared zero axis'))
  assert.throws(at({ better: 'same' }), message('BeforeAfterBar "Log <lines>": better must be lower|higher'))
})

test('BeforeAfterBar widths: a tiny value stays visible, zero stays empty, both zero do not divide by zero', () => {
  const widths = (patch: Partial<BeforeAfter>) => [...BeforeAfterBar({ ...stat, ...patch }).matchAll(/class="fill" x="0" y="0" width="([^"]+)"/g)].map(
    (m) => m[1])
  assert.deepEqual(widths({ before: 100000, after: 1 }), ['100', '0.8'])
  assert.deepEqual(widths({ before: 3, after: 0 }), ['100', '0'])
  assert.deepEqual(widths({ before: 0, after: 0 }), ['0', '0'])
  assert.deepEqual(widths({ before: 1, after: 3 }), ['33.3', '100'])
})

const card = { n: 3, badge: 'Ed<ge', title: 'Quiet & calm', stat, partner: 'for > partner', agents: "for 'agents'", source: 'log "a"' }
const kpis = [
  { label: 'One', value: 1234.5, unit: 'ms', note: 'n1' }, { label: 'Two', value: 'many' }, { label: 'Three', value: 2.25 }, { label: 'Four', value: 0 },
]
const ranked = {
  title: 'Ranked <t>', unit: 'ms', source: 's & r', note: 'read "me"',
  items: [{ label: 'small', value: 0.001 }, { label: 'big<', value: 2000 }, { label: 'none', value: 0 }, { label: 'mid', value: 500 }],
}
const trend = {
  title: 'Trend <t>', unit: 'runs', source: 's & t', note: 'n "t"',
  points: [{ label: 'jan<', value: 1500 }, { label: 'feb', value: 4000 }, { label: 'mar>', value: 2500 }],
}

test('components render their exact markup', () => {
  assert.equal(...golden('before-after.html', BeforeAfterBar(stat)))
  assert.equal(...golden('before-after-vi.html', BeforeAfterBar({ label: 'L', unit: 'u', before: 1440, after: 2.5, better: 'higher' }, 'vi-VN')))
  assert.equal(...golden('card.html', EditorialCard(card)))
  assert.equal(...golden('card-vi.html', EditorialCard({ ...card, n: 11, stat: { ...stat, before: 1440.5, after: 2400 } }, 'vi-VN')))
  assert.equal(...golden('kpis.html', KpiStrip(kpis)))
  assert.equal(...golden('kpis-vi.html', KpiStrip(kpis, 'vi-VN')))
  assert.equal(...golden('ranked.html', RankedBars(ranked)))
  assert.equal(...golden('ranked-plain-vi.html', RankedBars({ title: 'T', unit: 'u', source: 's',
    items: [{ label: 'a', value: 0 }, { label: 'b', value: 0 }] }, 'vi-VN')))
  assert.equal(...golden('sparkline.html', Sparkline(trend)))
  assert.equal(...golden('sparkline-flat-vi.html',
    Sparkline({ title: 'T', unit: 'u', source: 's', points: [{ label: 'a', value: 0 }, { label: 'b', value: 0 }] },
    'vi-VN')))
  assert.equal(...golden('sparkline-negative.html',
    Sparkline({ title: 'T', unit: 'u', source: 's', points: [{ label: 'a', value: -5 }, { label: 'b', value: 1005 }] })))
  assert.equal(...golden('phone-src.html', PhoneFrame({ caption: 'c<', title: 't"', src: 'https://demo.example/a?b=1&c=2' })))
  assert.equal(...golden('phone-srcdoc.html', PhoneFrame({ caption: 'c', title: 't', srcdoc: '<p class="x">hi</p>' })))
})

test('EditorialCard, KpiStrip, RankedBars, Sparkline and PhoneFrame name each refusal', () => {
  assert.throws(() => EditorialCard(bad(card, { n: 0 })), message('EditorialCard: n must be a positive integer'))
  assert.throws(() => EditorialCard(bad(card, { n: 1.5 })), message('EditorialCard: n must be a positive integer'))
  for (const k of ['badge', 'title', 'partner', 'agents', 'source']) {
    assert.throws(() => EditorialCard(bad(card, { [k]: ' ' })), message(`EditorialCard 3: ${k} required`))
  }
  assert.throws(() => KpiStrip(kpis.slice(1)), message('KpiStrip: exactly 4 metrics, got 3'))
  assert.throws(() => KpiStrip(null as never), message('KpiStrip: exactly 4 metrics, got 0'))
  assert.throws(() => KpiStrip([...kpis.slice(0, 3), { label: ' ', value: 1 }]), message('KpiStrip[3]: label required'))
  assert.throws(() => KpiStrip([...kpis.slice(0, 3), { label: 'x', value: ' ' }]), message('KpiStrip[3]: value required'))
  assert.throws(() => KpiStrip([...kpis.slice(0, 3), { label: 'x', value: Infinity }]), message('KpiStrip[3]: value required'))

  const r = (patch: Record<string, unknown>) => () => RankedBars(bad(ranked, patch))
  assert.throws(r({ title: '' }), message('RankedBars: title required'))
  assert.throws(r({ unit: '' }), message('RankedBars "Ranked <t>": refused, no unit'))
  assert.throws(r({ source: '' }), message('RankedBars "Ranked <t>": source required'))
  assert.throws(r({ items: [ranked.items[0]] }), message('RankedBars "Ranked <t>": 2+ items'))
  assert.throws(r({ items: 'no' }), message('RankedBars "Ranked <t>": 2+ items'))
  for (const item of [{ label: '', value: 1 }, { label: 'a', value: Number.NaN }, { label: 'a', value: -1 }]) {
    assert.throws(r({ items: [ranked.items[0], item] }), message('RankedBars "Ranked <t>": bad item'))
  }

  const s = (patch: Record<string, unknown>) => () => Sparkline(bad(trend, patch))
  assert.throws(s({ title: '' }), message('Sparkline: title required'))
  assert.throws(s({ unit: '' }), message('Sparkline "Trend <t>": refused, no unit'))
  assert.throws(s({ source: '' }), message('Sparkline "Trend <t>": source required'))
  assert.throws(s({ points: [trend.points[0]] }), message('Sparkline "Trend <t>": 2+ points'))
  assert.throws(s({ points: 'no' }), message('Sparkline "Trend <t>": 2+ points'))
  for (const point of [{ label: '', value: 1 }, { label: 'a', value: '1' }]) {
    assert.throws(s({ points: [trend.points[0], point] }), message('Sparkline "Trend <t>": bad point'))
  }

  const src = 'https://demo.example/'
  assert.throws(() => PhoneFrame({ caption: '', title: 't', src }), message('PhoneFrame: caption and title required'))
  assert.throws(() => PhoneFrame({ caption: 'c', title: ' ', src }), message('PhoneFrame: caption and title required'))
  assert.throws(() => PhoneFrame({ caption: 'c', title: 't' }), message('PhoneFrame: give exactly one of src or srcdoc'))
  assert.throws(() => PhoneFrame({ caption: 'c', title: 't', src, srcdoc: 'x' }), message('PhoneFrame: give exactly one of src or srcdoc'))
  for (const url of ['http://demo.example/', 'xhttps://demo.example/', 'https://demo.example/a b', 'https://demo.example/"']) {
    assert.throws(() => PhoneFrame({ caption: 'c', title: 't', src: url }), message('PhoneFrame: src must be an https URL'))
  }
})

test('deckCss is the exact stylesheet for a brand, both palettes and the radius and fonts filled in', () => {
  assert.equal(...golden('deck.css', deckCss(brand)))
})

const brief = () => ({
  slug: 'demo-deck', eyebrow: 'Eye <brow>', title: 'Title & more', dek: 'Dek "x"', date: '2026-03-05', kpis,
  cards: [
    { badge: 'B1', title: 'T1', stat: { label: 'L1', unit: 'u', before: 10, after: 5, better: 'lower' }, partner: 'p1', agents: 'a1', source: 'src <one>' },
    { badge: 'B2', title: 'T2', stat: { label: 'L2', unit: 'u', before: 5, after: 10, better: 'higher', note: 'n2' }, partner: 'p2', agents: 'a2',
      source: 'src two' },
  ],
  ranked, trend, phone: { caption: 'On a phone', card: 2 }, unchecked: ['first <x>', 'second'],
})

test('renderDeck emits the exact page and fragment with charts and a card phone view', () => {
  const deck = renderDeck(brief(), brand)
  assert.equal(...golden('deck-page.html', deck.page))
  assert.equal(...golden('deck-fragment.html', deck.fragment))
})

test('renderDeck with one card, a URL phone, no charts and the dark theme', () => {
  const one = { ...brief(), cards: brief().cards.slice(0, 1), ranked: undefined, trend: undefined, phone: { caption: 'Live', src: 'https://demo.example/x' } }
  const { ranked: _r, trend: _t, ...input } = one
  assertGolden('deck-one.html', renderDeck(input, { ...brand, theme: 'dark' }).page)
  const { phone: _p, ...noPhone } = input
  const plain = renderDeck(noPhone, brand).fragment
  assert.equal(plain.includes('data-component="PhoneFrame"'), false)
  assert.equal(plain.includes('class="charts"'), false)
  assert.equal(renderDeck({ ...noPhone, ranked }, brand).fragment.includes('<li>s &amp; r</li>'), true)
  assert.equal(renderDeck({ ...noPhone, trend }, brand).fragment.includes('<li>s &amp; t</li>'), true)
})

test('renderDeck refusals carry the card index, the brief errors and the leak scan', () => {
  assert.throws(() => renderDeck(null, brand), message('invalid brief:\n  - brief: must be a JSON object'))
  assert.throws(() => renderDeck({ ...brief(), slug: 'X', date: 'y' }, brand),
    message('invalid brief:\n  - slug: a-z0-9- (it becomes the URL)\n  - date: YYYY-MM-DD'))
  const b = brief()
  b.cards[1] = bad(must(b.cards[1], 'b.cards[1]'), { stat: { label: 'L2', unit: '', before: 5, after: 10, better: 'higher' } })
  assert.throws(() => renderDeck(b, brand), message('cards[1]: BeforeAfterBar "L2": refused, no unit'))
})

test('validateBrief names every shape error exactly', () => {
  const only = (patch: Record<string, unknown>) => validateBrief({ ...brief(), ...patch })
  assert.deepEqual(validateBrief(brief()), [])
  assert.deepEqual(validateBrief([]), ['brief: must be a JSON object'])
  assert.deepEqual(validateBrief('x'), ['brief: must be a JSON object'])
  assert.deepEqual(validateBrief({}), [
    'brief: missing "slug"', 'brief: missing "eyebrow"', 'brief: missing "title"', 'brief: missing "dek"', 'brief: missing "date"',
    'brief: missing "kpis"', 'brief: missing "cards"', 'brief: missing "unchecked"', 'slug: a-z0-9- (it becomes the URL)', 'date: YYYY-MM-DD',
    'cards: 1-12, one point each', 'unchecked: say what was not checked (1+ lines)',
  ])
  assert.deepEqual(only({ extra: 1 }), ['brief: unknown key "extra"'])
  for (const slug of ['ab', '-abc', 'aBc', 'abc_', `a${'b'.repeat(61)}`, 7]) assert.deepEqual(only({ slug }), ['slug: a-z0-9- (it becomes the URL)'],
    String(slug))
  for (const slug of ['abc', `a${'b'.repeat(60)}`]) assert.deepEqual(only({ slug }), [])
  for (const date of ['2026-3-05', 'x2026-03-05', '2026-03-05x', 5]) assert.deepEqual(only({ date }), ['date: YYYY-MM-DD'], String(date))
  const c = must(brief().cards[0], 'brief().cards[0]')
  assert.deepEqual(only({ cards: [], phone: undefined }), ['cards: 1-12, one point each'])
  assert.deepEqual(only({ cards: Array.from({ length: 13 }, () => c) }), ['cards: 1-12, one point each'])
  assert.deepEqual(only({ cards: Array.from({ length: 12 }, () => c) }), [])
  assert.deepEqual(only({ cards: 'x', phone: undefined }), ['cards: 1-12, one point each'])
  assert.deepEqual(only({ cards: [1, { ...c, odd: 1 }] }), ['cards[0]: must be an object', 'cards[1]: unknown key "odd"'])
  assert.deepEqual(only({ cards: [c, { ...c, stat: 3 }] }), ['cards[1].stat: required, with a before (baseline) value'])
  assert.deepEqual(only({ cards: [c, { ...c, stat: { ...c.stat, better: 'x' } }] }), ['cards[1].stat.better: must be "lower" or "higher"'])
  assert.deepEqual(only({ kpis: {} }), ['kpis: must be an array'])
  for (const item of [1, { value: 1 }, { label: 'a' }, { label: 'a', value: Infinity }]) {
    assert.deepEqual(only({ kpis: [item] }), ['kpis: each item needs label and string|number value'])
  }
  for (const unchecked of [[], 'x']) assert.deepEqual(only({ unchecked }), ['unchecked: say what was not checked (1+ lines)'])
  for (const chart of [null, { ...ranked, title: 1 }, { ...ranked, unit: 1 }, { ...ranked, source: 1 }, { ...ranked, items: 1 }]) {
    assert.deepEqual(only({ ranked: chart }), ['ranked: invalid chart object'])
  }
  assert.deepEqual(only({ trend: { ...trend, points: 1 } }), ['trend: invalid chart object'])
  for (const row of [1, { label: 1, value: 1 }, { label: 'a', value: '1' }]) {
    assert.deepEqual(only({ ranked: { ...ranked, items: [row] } }), ['ranked.items: invalid row'])
    assert.deepEqual(only({ trend: { ...trend, points: [row] } }), ['trend.points: invalid row'])
  }
  const phone = ['phone: { caption, card } or { caption, src }']
  assert.deepEqual(only({ phone: 1 }), phone)
  assert.deepEqual(only({ phone: {} }), phone)
  assert.deepEqual(only({ phone: { card: 1, src: 'x' } }), phone)
  for (const card of [0, 3, 1.5, '1']) assert.deepEqual(only({ phone: { card } }), ['phone.card: a 1-based card number from cards'])
  assert.deepEqual(only({ phone: { card: 1 } }), [])
  assert.deepEqual(only({ phone: { src: 4 } }), [])
})

test('renderDeck defaults wrong-typed text to empty rather than printing it', () => {
  const input = { ...brief(), eyebrow: 1, dek: 2, unchecked: ['kept', 3], ranked: undefined, trend: undefined, phone: undefined }
  const { ranked: _r, trend: _t, phone: _p, ...rest } = input
  const html = renderDeck(rest, brand).fragment
  assert.ok(html.includes('<span></span><time'))
  assert.ok(html.includes('<p class="dek"></p>'))
  assert.ok(html.includes('<ul><li>kept</li></ul>'))
  assert.throws(() => renderDeck({ ...rest, title: 1, phone: { src: 'https://demo.example/' } }, brand), message('PhoneFrame: caption and title required'))
  for (const k of ['badge', 'title', 'partner', 'agents', 'source']) {
    assert.throws(() => renderDeck({ ...rest, cards: [{ ...brief().cards[0], [k]: 1 }] }, brand), message(`EditorialCard 1: ${k} required`))
  }
  assert.throws(() => renderDeck(
    { ...rest, cards: [bad(must(brief().cards[0], 'brief().cards[0]'), { stat: { unit: 'u', before: 1, after: 1, better: 'lower' } })] }, brand),
    message('cards[0]: BeforeAfterBar: label required'))
  assert.throws(() => renderDeck(
    { ...rest, cards: [bad(must(brief().cards[0], 'brief().cards[0]'), { stat: { label: 'l', unit: 'u', after: 1, better: 'lower' } })] }, brand),
    message('cards[0]: BeforeAfterBar "l": refused, no baseline (before) value'))
  assert.throws(() => renderDeck(
    { ...rest, cards: [bad(must(brief().cards[0], 'brief().cards[0]'), { stat: { label: 'l', unit: 'u', before: 1, better: 'lower' } })] }, brand),
    message('cards[0]: BeforeAfterBar "l": refused, no after value'))
  assert.throws(() => renderDeck(
    { ...rest, cards: [bad(must(brief().cards[0], 'brief().cards[0]'), { stat: { label: 'l', before: 1, after: 1, better: 'lower' } })] }, brand),
    message('cards[0]: BeforeAfterBar "l": refused, no unit'))
})
