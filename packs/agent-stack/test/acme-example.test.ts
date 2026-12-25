// The real end-to-end deck: examples/acme-v3-brief.json rendered through bin/cyto-showcase.ts with the acme brand.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, loadBrand } from '../src/brand.ts'
import { scanForLeaks } from '../src/leak.ts'
import { validateBrief } from '../showcase/render-deck.ts'
import { SAMPLES, cleanupTmp, creatorListFile, mkTmp } from './helpers.ts'

after(cleanupTmp)
const BIN = join(import.meta.dirname, '../bin/cyto-showcase.ts')
const BRIEF = join(ROOT, 'examples/acme-v3-brief.json')
const brief = JSON.parse(readFileSync(BRIEF, 'utf8'))
const run = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args],
  { encoding: 'utf8', env: { ...process.env, SISO_CREATOR_HASHES: '', CYTO_CREATOR_HASHES: '' } })
const count = (s: string, needle: string) => s.split(needle).length - 1

const out = mkTmp('cyto-acme-')
const result = run(BRIEF, '--brand', 'acme', '--out', out, '--creator-hashes', creatorListFile())
const page = existsSync(join(out, 'index.html')) ? readFileSync(join(out, 'index.html'), 'utf8') : ''
const fragment = existsSync(join(out, 'fragment.html')) ? readFileSync(join(out, 'fragment.html'), 'utf8') : ''

test('cyto-showcase renders the Acme v3 brief with exit code 0 and a clean leak scan', () => {
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /leak scan: clean, 1 creator list/)
  assert.match(result.stdout, /publish: show-page .+ acme-v3-brief/)
})
test('the page is one valid, balanced, self-contained HTML document', () => {
  assert.match(page, /^<!doctype html>/)
  assert.match(page, /<html lang="en">/)
  assert.equal(count(page, '<body>'), 1)
  for (const tag of ['section', 'article', 'figure', 'svg', 'dl', 'ol', 'ul', 'style']) {
    assert.equal(count(page, `<${tag}`), count(page, `</${tag}>`), `unbalanced <${tag}>`)
  }
  assert.ok(Buffer.byteLength(page) < 100 * 1024, 'preview must weigh under 100 KB')
})
test('it contains inline SVG charts', () => {
  assert.ok(count(page, '<svg') >= 10, `${count(page, '<svg')} svg elements`)
  assert.match(page, /<svg class="bar" viewBox="0 0 100 10"/)
})
test('it loads nothing external: no scripts, links, imports, fonts, CDNs or URLs', () => {
  for (const re of [/<script/i, /<link\b/i, /@import/i, /@font-face/i, /url\(/i, /https?:\/\//i, /\/\/cdn\./i, /<img\b/i, /<embed|<object/i]) {
    assert.doesNotMatch(page, re, String(re))
    assert.doesNotMatch(fragment, re, `fragment ${re}`)
  }
})
test('zero leak hits on the page, fragment and brief, with and without a creator list', () => {
  const lists = [{}, { creatorHashes: [] }]
  for (const text of [page, fragment, readFileSync(BRIEF, 'utf8')]) for (const o of lists) assert.deepEqual(scanForLeaks(text, o), [])
  assert.doesNotMatch(page, /\/Users\/|\/home\/|~\//)
})
test('every component renders: EditorialCard x5, BeforeAfterBar x5, KpiStrip, RankedBars, PhoneFrame', () => {
  const raw = (c: string) => count(page, `data-component="${c}"`)
  assert.equal(raw('EditorialCard'), 5)
  assert.equal(raw('BeforeAfterBar'), 5)
  assert.equal(raw('KpiStrip'), 1)
  assert.equal(raw('RankedBars'), 1)
  assert.equal(raw('PhoneFrame'), 1)
  assert.equal(count(page, '<svg'), 14) // 5 cards x 2 bars + 4 ranked bars
})
test('the fragment is one scoped section with no document wrapper', () => {
  assert.doesNotMatch(fragment, /<!doctype|<html|<body/i)
  assert.match(fragment, /^<section class="cyto-deck" data-brand="acme" data-deck="v3-brief" lang="en">/)
})
test('the brief validates and has exactly four KPIs and five cards in code, docs, tests, UI, tier order', () => {
  assert.deepEqual(validateBrief(brief), [])
  assert.equal(brief.kpis.length, 4)
  assert.deepEqual(brief.cards.map((c: { badge: string }) => c.badge), ['Code', 'Docs', 'Tests', 'UI', 'Tier'])
})
test('golden figures: the verified metrics are in the brief exactly', () => {
  const stat = (badge: string) => brief.cards.find((c: { badge: string }) => c.badge === badge).stat
  assert.deepEqual([stat('Code').before, stat('Code').after, stat('Code').unit], [287000, 49000, 'LOC'])
  assert.deepEqual([stat('Docs').before, stat('Docs').after, stat('Docs').unit], [83000, 321, 'lines'])
  assert.deepEqual([stat('Tests').before, stat('Tests').after, stat('Tests').unit], [408000, 33000, 'LOC'])
  assert.deepEqual([stat('UI').before, stat('UI').after], [805000, 805000])
  assert.deepEqual([stat('Tier').before, stat('Tier').after], [0, 3])
  const kpi = Object.fromEntries(brief.kpis.map((k: { label: string; value: unknown }) => [k.label, k.value]))
  assert.equal(kpi['Lock checks'], '232/232')
  assert.equal(kpi['Box UI routes'], '126/126')
  assert.equal(kpi['Tests passing'], '1,693/1,693')
  assert.equal(kpi['Runtime dependencies'], 0)
  assert.match(brief.cards[0].stat.note, /5\.8x/)
})
test('golden render: the figures and their words appear in the page', () => {
  for (const w of ['287,000', '49,000', '83,000', '321', '408,000', '33,000', '805,000', '232/232', '126/126', '1,693/1,693']) {
    assert.ok(page.includes(w), `missing ${w}`)
  }
  assert.match(page, /83% lower \(better\)/) // 287K to 49K
  assert.match(page, /100% lower \(better\)/) // 83K to 321 rounds to 100
  assert.match(page, /92% lower \(better\)/) // 408K to 33K
  assert.match(page, /no change/) // frozen UI
  assert.match(page, /up from zero to 3 tier \(better\)/)
})
test('code, docs, tests and UI each keep their own card, unit and source', () => {
  const units = brief.cards.slice(0, 4).map((c: { stat: { unit: string } }) => c.stat.unit)
  assert.deepEqual(units, ['LOC', 'lines', 'LOC', 'LOC'])
  assert.equal(new Set(brief.cards.map((c: { title: string }) => c.title)).size, 5)
  assert.ok(brief.cards.every((c: { source: string }) => c.source.length > 20))
  assert.match(brief.ranked.title, /never summed/)
})
test('the page is branded from clients/acme/brand.json and offers light, dark and auto', () => {
  const b = loadBrand('acme')
  assert.match(page, /data-brand="acme"/)
  assert.ok(page.includes(b.colors.light.accent) && page.includes(b.colors.dark.accent))
  for (const id of ['cyto-t-auto', 'cyto-t-light', 'cyto-t-dark']) assert.ok(page.includes(id), id)
  assert.match(page, /prefers-reduced-motion:reduce/)
})
test('the phone frame is a sandboxed self-contained srcdoc at 390 x 844', () => {
  assert.match(page, /<iframe title="[^"]+" width="390" height="844" loading="lazy" srcdoc="/)
  assert.match(page, /sandbox=""/)
})
test('the "not checked" list is on the page, honest about unverified figures', () => {
  assert.match(page, /Not checked/)
  assert.match(page, /not re-measured by this repo/)
})
test('rendering twice gives byte-identical output', () => {
  const again = mkTmp('cyto-acme2-')
  assert.equal(run(BRIEF, '--brand', 'acme', '--out', again).status, 0)
  assert.equal(readFileSync(join(again, 'index.html'), 'utf8'), page)
  assert.equal(readFileSync(join(again, 'fragment.html'), 'utf8'), fragment)
})
test('the same brief renders for every brand', () => {
  for (const brand of ['siso']) {
    const d = mkTmp('cyto-acme3-')
    assert.equal(run(BRIEF, '--brand', brand, '--out', d).status, 0, brand)
    assert.match(readFileSync(join(d, 'index.html'), 'utf8'), new RegExp(`data-brand="${brand}"`))
  }
})
test('a leak planted in the brief is refused with exit 2 and nothing is written', () => {
  const planted = JSON.parse(JSON.stringify(brief))
  planted.cards[0].partner = `Ask ${SAMPLES.email} about it.`
  const dir = mkTmp('cyto-acme4-')
  const file = join(dir, 'planted.json')
  writeFileSync(file, JSON.stringify(planted))
  const r = run(file, '--brand', 'acme', '--out', join(dir, 'out'))
  assert.equal(r.status, 2)
  assert.ok(!existsSync(join(dir, 'out')))
  assert.ok(!r.stderr.includes(SAMPLES.email))
})
test('a card with no baseline is refused with exit 1', () => {
  const broken = JSON.parse(JSON.stringify(brief))
  delete broken.cards[1].stat.before
  const dir = mkTmp('cyto-acme5-')
  const file = join(dir, 'broken.json')
  writeFileSync(file, JSON.stringify(broken))
  const r = run(file, '--brand', 'acme', '--out', join(dir, 'out'))
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no baseline/)
})
