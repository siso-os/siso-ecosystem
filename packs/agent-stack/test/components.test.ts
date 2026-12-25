import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BeforeAfterBar, EditorialCard, KpiStrip, PhoneFrame, RankedBars, Sparkline, deltaWords, esc,
  type BeforeAfter,
} from '../showcase/components.ts'
import { must } from '../src/must.ts'

const stat: BeforeAfter = { label: 'Log lines', unit: 'lines/day', before: 1440, after: 24, better: 'lower' }
/** A stat with invalid values planted on it, to prove the component refuses them. */
const planted = (bad: Record<string, unknown>): BeforeAfter => Object.assign({ ...stat }, bad)
const card = { n: 1, badge: 'Edge', title: 'Quieter', stat, partner: 'p', agents: 'a', source: 's' }

test('BeforeAfterBar throws when the baseline is missing, null, NaN or a string', () => {
  for (const before of [undefined, null, Number.NaN, '1440', Infinity]) {
    assert.throws(() => BeforeAfterBar(planted({ before })), /refused, no baseline/)
  }
})

test('BeforeAfterBar refuses a missing after value, a missing unit and negative values', () => {
  assert.throws(() => BeforeAfterBar(planted({ after: undefined })), /no after value/)
  assert.throws(() => BeforeAfterBar({ ...stat, unit: ' ' }), /refused, no unit/)
  assert.throws(() => BeforeAfterBar({ ...stat, before: -1 }), /shared zero axis/)
})

test('BeforeAfterBar draws both bars on one axis from zero and states the change in words', () => {
  const html = BeforeAfterBar(stat)
  assert.match(html, /<rect class="fill" x="0" y="0" width="100" height="10"\/>/) // before = the axis max
  assert.match(html, /<rect class="fill" x="0" y="0" width="1.7" height="10"\/>/) // 24 / 1440
  assert.match(html, /98% lower \(better\)/)
  assert.match(html, /lines\/day, same axis from zero/)
})

test('deltaWords handles better/worse, from-zero and no change', () => {
  assert.equal(deltaWords({ ...stat, before: 10, after: 20, better: 'lower' }), '100% higher (worse)')
  assert.equal(deltaWords({ ...stat, before: 0, after: 15, better: 'higher', unit: 'checks' }), 'up from zero to 15 checks (better)')
  assert.equal(deltaWords({ ...stat, before: 5, after: 5 }), 'no change')
})

test('EditorialCard renders number, badge, before→after, bar, both callouts and source', () => {
  const html = EditorialCard({ ...card, n: 4 })
  for (const s of ['>04<', 'class="badge">Edge<', 'stat-before">1,440<', 'stat-after">24<', 'data-component="BeforeAfterBar"',
    'Why it matters to the partner', 'Why it supercharges agents', 'Source: s']) assert.ok(html.includes(s), s)
})

test('EditorialCard refuses a stat with no baseline before rendering anything', () => {
  assert.throws(() => EditorialCard({ ...card, stat: planted({ before: undefined }) }), /no baseline/)
})

test('KpiStrip takes exactly four metrics', () => {
  const k = { label: 'L', value: 1 }
  assert.equal((KpiStrip([k, k, k, k]).match(/class="kpi"/g) ?? []).length, 4)
  assert.throws(() => KpiStrip([k, k, k]), /exactly 4/)
})

test('RankedBars sorts high to low, scales to the top item and needs a unit', () => {
  const p = { title: 'Volume', unit: 'MB/day', source: 'audit', items: [{ label: 'b', value: 10 }, { label: 'a', value: 150 }] }
  const html = RankedBars(p)
  assert.ok(html.indexOf('>a<') < html.indexOf('>b<'))
  assert.match(html, /width="6.7"/)
  assert.throws(() => RankedBars({ ...p, unit: '' }), /no unit/)
})

test('Sparkline prints low, peak and last, needs 2+ points and a unit', () => {
  const p = { title: 'Commits', unit: 'commits/day', source: 'git', points: [{ label: 'a', value: 3 }, { label: 'b', value: 9 }, { label: 'c', value: 4 }] }
  const html = Sparkline(p)
  assert.match(html, /<polyline class="line" points="[\d., ]+"\/>/)
  assert.match(html, /<dt>Peak<\/dt><dd>9 <small>b<\/small>/)
  assert.throws(() => Sparkline({ ...p, points: [must(p.points[0])] }), /2\+ points/)
  assert.throws(() => Sparkline({ ...p, unit: '' }), /no unit/)
})

test('PhoneFrame is 390x844, https-only, exactly one of src or srcdoc', () => {
  const html = PhoneFrame({ caption: 'c', title: 't', src: 'https://demo.siso-show.pages.dev/' })
  assert.match(html, /width="390" height="844"/)
  assert.throws(() => PhoneFrame({ caption: 'c', title: 't', src: 'http://x.test/' }), /https/)
  assert.throws(() => PhoneFrame({ caption: 'c', title: 't', src: 'https://a/', srcdoc: '<p>' }), /exactly one/)
  assert.match(PhoneFrame({ caption: 'c', title: 't', srcdoc: '<p class="x">"hi"</p>' }), /srcdoc="&lt;p class=&quot;x&quot;&gt;/)
})

test('esc neutralises markup in every text prop', () => {
  assert.equal(esc(`<script>"&'`), '&lt;script&gt;&quot;&amp;&#39;')
  assert.ok(!EditorialCard({ ...card, title: '<img src=x onerror=alert(1)>' }).includes('<img'))
})
