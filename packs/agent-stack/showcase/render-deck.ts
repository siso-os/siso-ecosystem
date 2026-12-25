// Declarative brief + brand -> one self-contained deck, in two shapes from the same markup:
//   page      a standalone HTML document (Cloudflare Pages / show-page ready; light, dark and auto themes, no JS)
//   fragment  one <section> with scoped <style>, for T3 html_render or embedding in any host page
// Both are leak-scanned after rendering; a finding refuses the whole deck (LeakError), nothing is returned.
import type { Brand } from '../src/brand.ts'
import { assertNoLeaks, type ScanOptions } from '../src/leak.ts'
import {
  BeforeAfterBar, EditorialCard, KpiStrip, PhoneFrame, RankedBars, Sparkline, esc,
  type BeforeAfter, type Kpi, type RankedProps, type SparkProps,
} from './components.ts'
import { deckCss } from './deck-css.ts'
import { must } from '../src/must.ts'

export type BriefCard = { badge: string; title: string; stat: BeforeAfter; partner: string; agents: string; source: string }
export type Brief = {
  slug: string
  eyebrow: string
  title: string
  dek: string
  date: string
  kpis: Kpi[]
  cards: BriefCard[]
  ranked?: RankedProps | undefined
  trend?: SparkProps | undefined
  phone?: { caption: string; card?: number; src?: string } | undefined
  unchecked: string[]
}
export type Deck = { page: string; fragment: string }

const BRIEF_KEYS = new Set(['slug', 'eyebrow', 'title', 'dek', 'date', 'kpis', 'cards', 'ranked', 'trend', 'phone', 'unchecked'])
const REQUIRED = ['slug', 'eyebrow', 'title', 'dek', 'date', 'kpis', 'cards', 'unchecked']
const CARD_KEYS = new Set(['badge', 'title', 'stat', 'partner', 'agents', 'source'])

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function parseBeforeAfter(v: unknown, path: string, errors: string[]): BeforeAfter | null {
  if (!isObj(v)) { errors.push(`${path}: required, with a before (baseline) value`); return null }
  const { label, unit, before, after, better, note } = v
  if (better !== 'lower' && better !== 'higher') errors.push(`${path}.better: must be "lower" or "higher"`)
  return {
    label: isStr(label) ? label : '',
    unit: isStr(unit) ? unit : '',
    before: isNum(before) ? before : Number.NaN,
    after: isNum(after) ? after : Number.NaN,
    better: better === 'higher' ? 'higher' : 'lower',
    ...(isStr(note) ? { note } : {}),
  }
}

function parseKpis(v: unknown, errors: string[]): Kpi[] {
  if (!Array.isArray(v)) { errors.push('kpis: must be an array'); return [] }
  const out: Kpi[] = []
  for (const item of v) {
    if (!isObj(item) || !isStr(item['label']) || (!isStr(item['value']) && !isNum(item['value']))) {
      errors.push('kpis: each item needs label and string|number value')
      continue
    }
    out.push({
      label: item['label'],
      value: item['value'],
      ...(isStr(item['unit']) ? { unit: item['unit'] } : {}),
      ...(isStr(item['note']) ? { note: item['note'] } : {}),
    })
  }
  return out
}

function parseSeries(v: unknown, key: 'items' | 'points', label: string, errors: string[]): { title: string; unit: string;
  list: Array<{ label: string; value: number }>; source: string; note?: string } | undefined {
  if (v === undefined) return undefined
  if (!isObj(v) || !isStr(v['title']) || !isStr(v['unit']) || !isStr(v['source']) || !Array.isArray(v[key])) {
    errors.push(`${label}: invalid chart object`)
    return undefined
  }
  const list: Array<{ label: string; value: number }> = []
  for (const row of v[key]) {
    if (isObj(row) && isStr(row['label']) && isNum(row['value'])) list.push({ label: row['label'], value: row['value'] })
    else errors.push(`${label}.${key}: invalid row`)
  }
  return { title: v['title'], unit: v['unit'], list, source: v['source'], ...(isStr(v['note']) ? { note: v['note'] } : {}) }
}

export type ParsedBrief = { ok: true; value: Brief } | { ok: false; errors: string[] }

/** Parse an untrusted brief into a typed Brief with zero type casts. */
function parseBrief(b: unknown): ParsedBrief {
  const errors: string[] = []
  if (!isObj(b)) return { ok: false, errors: ['brief: must be a JSON object'] }
  for (const k of Object.keys(b)) if (!BRIEF_KEYS.has(k)) errors.push(`brief: unknown key "${k}"`)
  for (const k of REQUIRED) if (!(k in b)) errors.push(`brief: missing "${k}"`)
  const slug = isStr(b['slug']) && /^[a-z0-9][a-z0-9-]{2,60}$/.test(b['slug']) ? b['slug'] : ''
  if (!slug) errors.push('slug: a-z0-9- (it becomes the URL)')
  const date = isStr(b['date']) && /^\d{4}-\d{2}-\d{2}$/.test(b['date']) ? b['date'] : ''
  if (!date) errors.push('date: YYYY-MM-DD')
  const cards: BriefCard[] = []
  if (!Array.isArray(b['cards']) || b['cards'].length < 1 || b['cards'].length > 12) errors.push('cards: 1-12, one point each')
  else for (const [i, c] of b['cards'].entries()) {
    if (!isObj(c)) { errors.push(`cards[${i}]: must be an object`); continue }
    for (const k of Object.keys(c)) if (!CARD_KEYS.has(k)) errors.push(`cards[${i}]: unknown key "${k}"`)
    const stat = parseBeforeAfter(c['stat'], `cards[${i}].stat`, errors)
    if (stat) cards.push({
      badge: isStr(c['badge']) ? c['badge'] : '',
      title: isStr(c['title']) ? c['title'] : '',
      stat,
      partner: isStr(c['partner']) ? c['partner'] : '',
      agents: isStr(c['agents']) ? c['agents'] : '',
      source: isStr(c['source']) ? c['source'] : '',
    })
  }
  const unchecked: string[] = Array.isArray(b['unchecked']) ? b['unchecked'].filter(isStr) : []
  if (!Array.isArray(b['unchecked']) || b['unchecked'].length < 1) errors.push('unchecked: say what was not checked (1+ lines)')
  let phone: Brief['phone']
  if (b['phone'] !== undefined) {
    const p = b['phone']
    if (!isObj(p) || (p['card'] === undefined) === (p['src'] === undefined)) errors.push('phone: { caption, card } or { caption, src }')
    else if (p['card'] !== undefined) {
      if (typeof p['card'] !== 'number' || !Number.isInteger(p['card']) || p['card'] < 1 || !Array.isArray(b['cards']) || p['card'] > b['cards'].length) {
        errors.push('phone.card: a 1-based card number from cards')
      } else {
        phone = { caption: isStr(p['caption']) ? p['caption'] : '', card: p['card'] }
      }
    } else if (isStr(p['src'])) {
      phone = { caption: isStr(p['caption']) ? p['caption'] : '', src: p['src'] }
    }
  }
  const kpis = 'kpis' in b ? parseKpis(b['kpis'], errors) : []
  const rankedRaw = parseSeries(b['ranked'], 'items', 'ranked', errors)
  const trendRaw = parseSeries(b['trend'], 'points', 'trend', errors)
  if (errors.length) return { ok: false, errors }
  return {
    ok: true,
    value: {
      slug,
      eyebrow: isStr(b['eyebrow']) ? b['eyebrow'] : '',
      title: isStr(b['title']) ? b['title'] : '',
      dek: isStr(b['dek']) ? b['dek'] : '',
      date,
      kpis,
      cards,
      ...(rankedRaw ? { ranked: { title: rankedRaw.title, unit: rankedRaw.unit, items: rankedRaw.list, source: rankedRaw.source,
        ...(rankedRaw.note ? { note: rankedRaw.note } : {}) } } : {}),
      ...(trendRaw ? { trend: { title: trendRaw.title, unit: trendRaw.unit, points: trendRaw.list, source: trendRaw.source,
        ...(trendRaw.note ? { note: trendRaw.note } : {}) } } : {}),
      ...(phone ? { phone } : {}),
      unchecked,
    },
  }
}

/** Every reason the brief cannot render; components add their own refusals (missing baseline, missing unit). */
export function validateBrief(b: unknown): string[] {
  const parsed = parseBrief(b)
  return parsed.ok ? [] : parsed.errors
}

function themeSwitch(b: Brand): string {
  const opt = (id: string, label: string, on: boolean) =>
    `<input type="radio" name="cyto-theme" id="cyto-t-${id}" value="${id}"${on ? ' checked' : ''}><label for="cyto-t-${id}">${label}</label>`
  return `<fieldset class="theme" aria-label="Theme">${opt('auto', 'Auto', false)}${opt('light', 'Light', b.theme === 'light')}${opt('dark', 'Dark',
    b.theme === 'dark')}</fieldset>`
}

function longDate(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}

function body(brief: Brief, brand: Brand, phoneSrcdoc?: string, firstN = 1): string {
  const loc = brand.audience.locale
  const cards = brief.cards.map((c, i) => EditorialCard({ n: i + firstN, ...c }, loc)).join('\n')
  const charts = [brief.ranked && RankedBars(brief.ranked, loc), brief.trend && Sparkline(brief.trend, loc)].filter(Boolean)
  const phone = brief.phone
    ? PhoneFrame({
        caption: brief.phone.caption,
        title: `${brief.title}, phone view`,
        ...(brief.phone.src ? { src: brief.phone.src } : { srcdoc: phoneSrcdoc ?? '' }),
      })
    : ''
  const sources = [...new Set([
    ...brief.cards.map((c) => c.source),
    ...(brief.ranked ? [brief.ranked.source] : []),
    ...(brief.trend ? [brief.trend.source] : []),
  ])]
  return `<div class="wrap">
<header class="masthead">
<div class="eyebrow"><b>${esc(brand.name)}</b><span>${esc(brief.eyebrow)}</span><time datetime="${esc(brief.date)}">${esc(longDate(brief.date, loc)
)}</time>${themeSwitch(brand)}</div>
<h1>${esc(brief.title)}</h1>
<p class="dek">${esc(brief.dek)}</p>
<p class="for">For: ${esc(brand.audience.partner)}</p>
</header>
${KpiStrip(brief.kpis, loc)}
<section class="points" aria-label="Points"><h2 class="section-h">${brief.cards.length === 1 ? `Point ${firstN}`
  : `${brief.cards.length} points`} <small>one card each, baseline first</small></h2>
${cards}
</section>
${charts.length ? `<section class="charts" aria-label="Charts">${charts.join('\n')}</section>` : ''}
<section class="live" aria-label="Phone view and limits">${phone}<div class="checked"><h2 class="section-h">Not checked</h2><ul>${brief.unchecked
  .map((u) => `<li>${esc(u)}</li>`).join('')}</ul></div></section>
<footer><span>Sources</span><ol>${sources.map((s) => `<li>${esc(s)}</li>`)
  .join('')}</ol><span>Demo and drill data only. Checked for private data before rendering.</span></footer>
</div>`
}

const section = (brand: Brand, slug: string, inner: string, extra = '') =>
  `<section class="cyto-deck${extra}" data-brand="${esc(brand.slug)}" data-deck="${esc(slug)}" lang="${esc(brand.audience.locale)}"><style>${deckCss(brand
  )}</style>${inner}</section>`

const page = (brand: Brand, title: string, fragment: string) => `<!doctype html>
<html lang="${esc(brand.audience.locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · ${esc(brand.name)}</title>
<style>html,body{margin:0;background:${brand.colors[brand.theme].bg}}body{min-height:100vh}.cyto-deck{min-height:100vh}</style>
</head>
<body>
${fragment}
</body>
</html>
`

/** Render, then refuse if anything in the output would leak. */
export function renderDeck(brief: unknown, brand: Brand, scan: ScanOptions = {}): Deck {
  const parsed = parseBrief(brief)
  if (!parsed.ok) throw new Error(`invalid brief:\n  - ${parsed.errors.join('\n  - ')}`)
  const b = parsed.value
  for (const [i, c] of b.cards.entries()) {
    try { BeforeAfterBar(c.stat) } catch (e) { throw new Error(`cards[${i}]: ${e instanceof Error ? e.message : String(e)}`, { cause: e }) }
  }
  let phoneSrcdoc: string | undefined
  if (b.phone?.card) {
    const one: Brief = { ...b, cards: [must(b.cards[b.phone.card - 1])], ranked: undefined, trend: undefined, phone: undefined }
    const mini = section(brand, b.slug, body(one, brand, undefined, b.phone.card).replace(/<section class="live"[\s\S]*?<\/section>\n/, ''), ' compact')
    phoneSrcdoc = page(brand, b.title, mini)
  }
  const fragment = section(brand, b.slug, body(b, brand, phoneSrcdoc))
  const deck = { page: page(brand, b.title, fragment), fragment }
  assertNoLeaks(`deck "${b.slug}"`, deck.page, scan)
  return deck
}
