// Client brand profile: schema, contrast and privacy gate. A brand.json that fails any check is refused, never
// half-loaded. The design bar (showcase/design-bar.md) is enforced here where a machine can decide it: no pure
// black or white, no reflex fonts, no dead tone words, readable contrast in both themes.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanForLeaks, type ScanOptions } from './leak.ts'
import { parseJson } from './parse-json.ts'
import { must } from './must.ts'

export type Palette = { bg: string; surface: string; fg: string; muted: string; accent: string; line: string }
export type Brand = {
  slug: string
  name: string
  theme: 'light' | 'dark'
  colors: { light: Palette; dark: Palette }
  fonts: { display: string; body: string }
  radius: number
  audience: { partner: string; context: string; locale: string }
  tone: [string, string, string]
  do: string[]
  dont: string[]
  contact: string
}

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const CLIENTS = ['acme', 'siso'] as const

/** Training-data reflex fonts (from impeccable) plus the system defaults it bans. A brand may not lead with one. */
export const REFLEX_FONTS = [
  'fraunces', 'newsreader', 'lora', 'crimson', 'crimson pro', 'crimson text', 'playfair display', 'cormorant',
  'cormorant garamond', 'syne', 'ibm plex mono', 'ibm plex sans', 'ibm plex serif', 'space mono', 'space grotesk',
  'inter', 'dm sans', 'dm serif display', 'dm serif text', 'outfit', 'plus jakarta sans', 'instrument sans',
  'instrument serif', 'roboto', 'arial', 'open sans', 'system-ui', '-apple-system',
]
const DEAD_TONE = new Set(['modern', 'elegant', 'clean', 'sleek', 'innovative', 'cutting-edge', 'seamless'])

const KEYS = ['slug', 'name', 'theme', 'colors', 'fonts', 'radius', 'audience', 'tone', 'do', 'dont', 'contact']
const PALETTE_KEYS = ['bg', 'surface', 'fg', 'muted', 'accent', 'line']
const HEX = /^#[0-9a-f]{6}$/
const PURE = new Set(['#000000', '#ffffff'])

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 2 contrast ratio between two #rrggbb colors. */
export function contrast(a: string, b: string): number {
  const [hi = 0, lo = 0] = [luminance(a), luminance(b)].toSorted((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown, max = 200): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max

function strictKeys(where: string, v: Record<string, unknown>, keys: string[], errors: string[]) {
  for (const k of Object.keys(v)) if (!keys.includes(k)) errors.push(`${where}: unknown key "${k}"`)
  for (const k of keys) if (!(k in v)) errors.push(`${where}: missing "${k}"`)
}

function checkPalette(where: string, p: unknown, errors: string[]) {
  if (!isObj(p)) { errors.push(`${where}: must be an object`); return }
  strictKeys(where, p, PALETTE_KEYS, errors)
  for (const k of PALETTE_KEYS) {
    const c = p[k]
    if (typeof c !== 'string' || !HEX.test(c)) errors.push(`${where}.${k}: must be lowercase #rrggbb`)
    else if (PURE.has(c)) errors.push(`${where}.${k}: pure ${c} is banned; tint it toward the brand hue`)
  }
  const ok = PALETTE_KEYS.every((k) => typeof p[k] === 'string' && HEX.test(p[k]))
  if (!ok) return
  const pal = p as Palette
  const need: Array<[keyof Palette, keyof Palette, number]> = [
    ['fg', 'bg', 7], ['fg', 'surface', 7], ['muted', 'bg', 4.5], ['muted', 'surface', 4.5], ['accent', 'bg', 3],
  ]
  for (const [a, b, min] of need) {
    const r = contrast(pal[a], pal[b])
    if (r < min) errors.push(`${where}: ${a} on ${b} contrast ${r.toFixed(2)} < ${min}`)
  }
}

/** Returns every reason the value is not a valid Brand; empty means valid. */
export function validateBrand(v: unknown, scan: ScanOptions = {}): string[] {
  const errors: string[] = []
  if (!isObj(v)) return ['brand: must be a JSON object']
  strictKeys('brand', v, KEYS, errors)
  if (typeof v['slug'] !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(v['slug'])) errors.push('slug: lowercase a-z0-9-')
  if (!isText(v['name'], 40)) errors.push('name: 1-40 chars')
  if (v['theme'] !== 'light' && v['theme'] !== 'dark') errors.push('theme: "light" or "dark", derived from audience context')
  if (!isObj(v['colors'])) errors.push('colors: must be an object')
  else {
    strictKeys('colors', v['colors'], ['light', 'dark'], errors)
    checkPalette('colors.light', v['colors']['light'], errors)
    checkPalette('colors.dark', v['colors']['dark'], errors)
  }
  if (!isObj(v['fonts'])) errors.push('fonts: must be an object')
  else {
    strictKeys('fonts', v['fonts'], ['display', 'body'], errors)
    for (const k of ['display', 'body'] as const) {
      const stack = v['fonts'][k]
      if (!isText(stack)) { errors.push(`fonts.${k}: a CSS font stack`); continue }
      const families = stack.split(',').map((f) => f.trim().replace(/^["']|["']$/g, '').toLowerCase())
      if (REFLEX_FONTS.includes(must(families[0]))) errors.push(`fonts.${k}: "${families[0]}" is a reflex font; look further`)
      if (!/(serif|sans-serif|monospace)$/.test(must(families[families.length - 1]))) {
        errors.push(`fonts.${k}: end the stack with a generic family`)
      }
      if (/[<>;{}\\']/.test(stack) || (stack.split('"').length - 1) % 2) {
        errors.push(`fonts.${k}: use plain names and paired double quotes only`)
      }
    }
    if (isText(v['fonts']['display']) && v['fonts']['display'] === v['fonts']['body']) errors.push('fonts: pair two families, not one')
  }
  if (typeof v['radius'] !== 'number' || !Number.isInteger(v['radius']) || v['radius'] < 0 || v['radius'] > 24) {
    errors.push('radius: integer px 0-24')
  }
  if (!isObj(v['audience'])) errors.push('audience: must be an object')
  else {
    strictKeys('audience', v['audience'], ['partner', 'context', 'locale'], errors)
    if (!isText(v['audience']['partner'])) errors.push('audience.partner: a role, never a person')
    if (!isText(v['audience']['context'])) errors.push('audience.context: when and where they read it')
    if (typeof v['audience']['locale'] !== 'string' || !/^[a-z]{2}(-[A-Z]{2})?$/.test(v['audience']['locale'])) {
      errors.push('audience.locale: BCP 47, e.g. en or vi-VN')
    }
  }
  if (!Array.isArray(v['tone']) || v['tone'].length !== 3 || !v['tone'].every((t) => isText(t, 24))) {
    errors.push('tone: exactly 3 words')
  } else {
    for (const t of v['tone']) if (DEAD_TONE.has(t.toLowerCase())) errors.push(`tone: "${t}" is a dead word`)
  }
  for (const k of ['do', 'dont'] as const) {
    const list = v[k]
    if (!Array.isArray(list) || list.length < 2 || !list.every((s) => isText(s, 160))) errors.push(`${k}: 2+ short rules`)
  }
  if (!isText(v['contact'], 80)) errors.push('contact: a generic role only')

  for (const f of scanForLeaks(JSON.stringify(v), scan)) errors.push(`privacy: ${f.kind}/${f.rule} ${f.sample}`)
  return errors
}

export function parseBrand(v: unknown, scan: ScanOptions = {}): Brand {
  const errors = validateBrand(v, scan)
  if (errors.length) throw new Error(`invalid brand:\n  - ${errors.join('\n  - ')}`)
  return v as Brand
}

export function loadBrand(slug: string, scan: ScanOptions = {}): Brand {
  if (!(CLIENTS as readonly string[]).includes(slug)) throw new Error(`unknown brand "${slug}" (${CLIENTS.join('|')})`)
  const brand = parseBrand(parseJson(readFileSync(join(ROOT, 'clients', slug, 'brand.json'), 'utf8')), scan)
  if (brand.slug !== slug) throw new Error(`clients/${slug}/brand.json says slug "${brand.slug}"`)
  return brand
}
