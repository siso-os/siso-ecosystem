// Showcase components: pure functions from props to HTML strings with plain inline SVG. No chart library, no
// framework, no network. Every component that shows a number shows its unit; a comparison without a baseline is
// refused (throws), not drawn. Styling lives in deckCss(); components only emit classes.
import { must } from '../src/must.ts'

export type Better = 'lower' | 'higher'
export type BeforeAfter = { label: string; unit: string; before: number; after: number; better: Better; note?: string }
export type Kpi = { label: string; value: string | number; unit?: string; note?: string }
export type CardProps = {
  n: number
  badge: string
  title: string
  stat: BeforeAfter
  partner: string
  agents: string
  source: string
}
export type RankedProps = { title: string; unit: string; items: Array<{ label: string; value: number }>; source: string; note?: string }
export type SparkProps = { title: string; unit: string; points: Array<{ label: string; value: number }>; source: string; note?: string }
export type PhoneProps = { caption: string; title: string; src?: string; srcdoc?: string }

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const esc = (s: unknown): string => String(s).replace(/[&<>"']/g, (c) => ESC[c] ?? c)

const fmt = (n: number, locale = 'en'): string =>
  new Intl.NumberFormat(locale, { maximumFractionDigits: n !== 0 && Math.abs(n) < 10 ? 1 : 0 }).format(n)

const r1 = (n: number) => Math.round(n * 10) / 10

function need(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

/** The change in words: "98% lower (better)", "up from zero (better)". */
export function deltaWords(s: BeforeAfter, locale = 'en'): string {
  const { before, after, better } = s
  if (before === after) return 'no change'
  const up = after > before
  const good = (better === 'higher') === up
  const verdict = good ? 'better' : 'worse'
  if (before === 0) return `up from zero to ${fmt(after, locale)} ${s.unit} (${verdict})`
  const pct = Math.abs(((after - before) / before) * 100)
  const pctTxt = pct >= 10 ? Math.round(pct).toString() : r1(pct).toString()
  return `${pctTxt}% ${up ? 'higher' : 'lower'} (${verdict})`
}

/** Same axis, same unit, baseline first. Throws when the baseline, the after value or the unit is missing. */
export function BeforeAfterBar(s: BeforeAfter, locale = 'en'): string {
  need(s && typeof s === 'object', 'BeforeAfterBar: props required')
  need(text(s.label), 'BeforeAfterBar: label required')
  need(finite(s.before), `BeforeAfterBar "${s.label}": refused, no baseline (before) value`)
  need(finite(s.after), `BeforeAfterBar "${s.label}": refused, no after value`)
  need(text(s.unit), `BeforeAfterBar "${s.label}": refused, no unit`)
  need(s.before >= 0 && s.after >= 0, `BeforeAfterBar "${s.label}": values must be >= 0 on a shared zero axis`)
  need(s.better === 'lower' || s.better === 'higher', `BeforeAfterBar "${s.label}": better must be lower|higher`)
  const max = Math.max(s.before, s.after) || 1
  const row = (cls: string, name: string, v: number) => {
    const w = r1(Math.max((v / max) * 100, v > 0 ? 0.8 : 0))
    return `<div class="ba-row ${cls}"><span class="ba-name">${name}</span><svg class="bar" viewBox="0 0 100 10" preserveAspectRatio="none" ` +
      `aria-hidden="true"><rect class="track" x="0" y="0" width="100" height="10"/><rect class="fill" x="0" y="0" ` +
        `width="${w}" height="10"/></svg><span class="num">${esc(fmt(v, locale))}</span></div>`
  }
  const words = deltaWords(s, locale)
  const aria = `${s.label}: before ${fmt(s.before, locale)}, after ${fmt(s.after, locale)} ${s.unit}; ${words}`
  return `<figure class="ba" data-component="BeforeAfterBar" role="img" aria-label="${esc(aria)}">${row('before', 'Before', s.before)}${row('after', 'After',
    s.after)}<figcaption>${esc(s.label)}, ${esc(s.unit)}, same axis from zero: <strong>${esc(words)}</strong>${s.note ? `. ${esc(s.note)}`
      : ''}</figcaption></figure>`
}

/** Numbered one-point card: badge, Before→After headline stat, its bar, and the two "why" callouts. */
export function EditorialCard(p: CardProps, locale = 'en'): string {
  need(Number.isInteger(p.n) && p.n > 0, 'EditorialCard: n must be a positive integer')
  for (const k of ['badge', 'title', 'partner', 'agents', 'source'] as const) need(text(p[k]), `EditorialCard ${p.n}: ${k} required`)
  const bar = BeforeAfterBar(p.stat, locale) // throws first if the baseline is missing
  const s = p.stat
  return `<article class="card" data-component="EditorialCard" id="point-${p.n}"><div class="card-grid">
<header class="card-head"><span class="card-n" aria-label="Point ${p.n}">${String(p.n).padStart(2,
  '0')}</span><span class="badge">${esc(p.badge)}</span></header>
<h3 class="card-title">${esc(p.title)}</h3>
<p class="stat"><span class="stat-before">${esc(fmt(s.before, locale))}</span><span class="arrow" aria-label="to">→</span><span class="stat-after">${esc(
  fmt(s.after, locale))}</span><span class="stat-unit">${esc(s.unit)}</span></p>
${bar}
<div class="why">
<section class="why-partner"><h4>Why it matters to the partner</h4><p>${esc(p.partner)}</p></section>
<section class="why-agents"><h4>Why it supercharges agents</h4><p>${esc(p.agents)}</p></section>
</div>
<p class="src">Source: ${esc(p.source)}</p>
</div></article>`
}

/** Four metrics, one row. Exactly four, so the strip never reflows into an orphan. */
export function KpiStrip(items: Kpi[], locale = 'en'): string {
  need(Array.isArray(items) && items.length === 4, `KpiStrip: exactly 4 metrics, got ${items?.length ?? 0}`)
  const cells = items.map((k, i) => {
    need(text(k.label), `KpiStrip[${i}]: label required`)
    need(finite(k.value) || text(k.value), `KpiStrip[${i}]: value required`)
    const v = typeof k.value === 'number' ? fmt(k.value, locale) : k.value
    return `<div class="kpi"><dt>${esc(k.label)}</dt><dd><span class="kpi-v">${esc(v)}</span>${k.unit ? `<span class="kpi-u">${esc(k.unit)}</span>`
      : ''}${k.note ? `<small>${esc(k.note)}</small>` : ''}</dd></div>`
  })
  return `<dl class="kpis" data-component="KpiStrip">${cells.join('')}</dl>`
}

/** Horizontal bars, sorted high to low, one shared zero axis, the value printed on every bar. */
export function RankedBars(p: RankedProps, locale = 'en'): string {
  need(text(p.title), 'RankedBars: title required')
  need(text(p.unit), `RankedBars "${p.title}": refused, no unit`)
  need(text(p.source), `RankedBars "${p.title}": source required`)
  need(Array.isArray(p.items) && p.items.length >= 2, `RankedBars "${p.title}": 2+ items`)
  for (const it of p.items) need(text(it.label) && finite(it.value) && it.value >= 0, `RankedBars "${p.title}": bad item`)
  const items = [...p.items].toSorted((a, b) => b.value - a.value)
  const max = must(items[0]).value || 1
  const rows = items.map((it, i) => {
    const w = r1(Math.max((it.value / max) * 100, it.value > 0 ? 0.8 : 0))
    return `<li class="rb-row${i === 0 ? ' top' : ''}"><span class="rb-label">${esc(it.label
    )}</span><svg class="bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect class="track" x="0" y="0" width="100" \
height="10"/><rect class="fill" x="0" y="0" width="${w}" height="10"/></svg><span class="num">${esc(fmt(it.value, locale))}</span></li>`
  })
  return `<figure class="chart ranked" data-component="RankedBars"><figcaption><h3>${esc(p.title)}</h3><span class="unit">${esc(p.unit
  )}</span></figcaption><ol>${rows.join('')}</ol>${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}<p class="src">Source: ${esc(p.source)}</p></figure>`
}

/** A labelled trend line: first and last label, min, max and last value printed, so it is never decoration. */
export function Sparkline(p: SparkProps, locale = 'en'): string {
  need(text(p.title), 'Sparkline: title required')
  need(text(p.unit), `Sparkline "${p.title}": refused, no unit`)
  need(text(p.source), `Sparkline "${p.title}": source required`)
  need(Array.isArray(p.points) && p.points.length >= 2, `Sparkline "${p.title}": 2+ points`)
  for (const pt of p.points) need(text(pt.label) && finite(pt.value), `Sparkline "${p.title}": bad point`)
  const W = 320, H = 72, PAD = 6
  const vals = p.points.map((pt) => pt.value)
  const lo = Math.min(0, ...vals), hi = Math.max(...vals)
  const span = hi - lo || 1
  const x = (i: number) => r1(PAD + (i * (W - 2 * PAD)) / (vals.length - 1))
  const y = (v: number) => r1(H - PAD - ((v - lo) / span) * (H - 2 * PAD))
  const pts = vals.map((v, i) => `${x(i)},${y(v)}`).join(' ')
  const iMax = vals.indexOf(hi), last = vals.length - 1
  const svg = `<svg class="spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${p.title}: from ${fmt(must(vals[0]),
    locale)} to ${fmt(must(vals[last]), locale)} ${p.unit}, peak ${fmt(hi, locale)}`)}"><line class="axis" x1="${PAD}" y1="${y(lo)}" x2="${W - PAD}" y2="${y(lo
    )}"/><polyline class="line" points="${pts}"/><circle class="peak" cx="${x(iMax)}" cy="${y(hi)}" r="3.5"/><circle class="last" cx="${x(last
    )}" cy="${y(must(vals[last]))}" r="3.5"/></svg>`
  const stats = `<dl class="spark-stats"><div><dt>Low</dt><dd>${esc(fmt(Math.min(...vals), locale))}</dd></div><div><dt>Peak</dt><dd>${esc(fmt(hi, locale)
  )} <small>${esc(must(p.points[iMax]).label)}</small></dd></div><div><dt>Last</dt><dd>${esc(fmt(must(vals[last]), locale)
  )} <small>${esc(must(p.points[last]).label)}</small></dd></div></dl>`
  return `<figure class="chart sparkline" data-component="Sparkline"><figcaption><h3>${esc(p.title)}</h3><span class="unit">${esc(p.unit
  )}</span></figcaption>${svg}<div class="spark-ends"><span>${esc(must(p.points[0]).label)}</span><span>${esc(must(p.points[last]).label
  )}</span></div>${stats}${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}<p class="src">Source: ${esc(p.source)}</p></figure>`
}

/** A 390x844 phone viewport: a live https page (the show-page URL) or a self-contained srcdoc. */
export function PhoneFrame(p: PhoneProps): string {
  need(text(p.caption) && text(p.title), 'PhoneFrame: caption and title required')
  need(Boolean(p.src) !== Boolean(p.srcdoc), 'PhoneFrame: give exactly one of src or srcdoc')
  if (p.src) need(/^https:\/\/[^\s"'<>]+$/.test(p.src), 'PhoneFrame: src must be an https URL')
  const body = p.src
    ? `src="${esc(p.src)}" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer"`
    : `srcdoc="${esc(p.srcdoc)}" sandbox=""`
  return `<figure class="phone" data-component="PhoneFrame"><div class="phone-scroll"><div class="phone-shell"><iframe title="${esc(p.title
  )}" width="390" height="844" loading="lazy" ${body}></iframe></div></div><figcaption>${esc(p.caption
  )} <span class="unit">390 × 844</span></figcaption></figure>`
}
