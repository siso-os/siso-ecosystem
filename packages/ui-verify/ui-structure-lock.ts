// ui-structure-lock: a feature map from the USER's side plus a DOM/ARIA control-tree lock (pstack's shape).
// Acme rule 4: built UI is locked and new work adds. Here a screen's HTML (or a browser's outerHTML) becomes a list of controls
// { scope, role, name, field } and the lock fails when a locked one is removed, renamed or moved, naming the exact field.
// Adding controls never fails. No browser needed: the same function runs on SSR output, a snapshot or `page.content()`.
// Parity is non-vacuous: a lock with no controls, or two screens that both render no controls, "match" only because both did
// nothing, so verifyLock and compareScreens refuse them (nonVacuousMatch from the truth package).
import { nonVacuousMatch } from '../truth/index.ts'
export interface Control { scope: string; role: string; name: string; field?: string }
export interface Feature { id: string; title: string; screen: string; controls: Control[] }
export interface FeatureMap { version: 1; features: Feature[] }
export type FailureKind = 'missing' | 'renamed-label' | 'renamed-field' | 'moved' | 'no-screen' | 'vacuous'
export interface Failure { feature: string; screen: string; kind: FailureKind; control: Control; message: string }

interface Node { tag: string; attrs: Record<string, string>; kids: Node[]; text: string; parent: Node | null }
const VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link', 'source', 'area', 'col', 'wbr'])
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const decodeEnt = (s: string): string => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => (e[0] === '#' ? String.fromCodePoint(e.charAt(1).toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m))
const squeeze = (s: string): string => decodeEnt(s).replace(/\s+/g, ' ').trim()

function parseHtml(html: string): Node {
  const root: Node = { tag: '#root', attrs: {}, kids: [], text: '', parent: null }
  let cur = root
  const re = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/gi
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m[2]) { // closing tag: pop to the nearest matching open element
      const t = m[2].toLowerCase()
      for (let n: Node | null = cur; n && n !== root; n = n.parent) if (n.tag === t) { cur = n.parent ?? root; break }
    } else if (m[3]) {
      const tag = m[3].toLowerCase(), attrs: Record<string, string> = {}
      for (const a of (m[4] ?? '').matchAll(/([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) attrs[(a[1] ?? '').toLowerCase()] = decodeEnt(a[2] ?? a[3] ?? a[4] ?? '')
      const n: Node = { tag, attrs, kids: [], text: '', parent: cur }
      cur.kids.push(n)
      if (!VOID.has(tag) && !(m[0] ?? '').endsWith('/>')) cur = n
    } else if (m[5]) cur.kids.push({ tag: '#text', attrs: {}, kids: [], text: m[5], parent: cur })
  }
  return root
}

const raw = (n: Node): string => (n.tag === '#text' ? n.text : n.kids.map(raw).join(''))
const textOf = (n: Node): string => squeeze(raw(n))
const walk = (n: Node, f: (n: Node) => void): void => { f(n); for (const k of n.kids) walk(k, f) }

const INPUT_ROLE: Record<string, string> = { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', submit: 'button', button: 'button', reset: 'button', image: 'button' }
const roleOf = (n: Node): string | null => {
  const explicit = n.attrs['role']?.split(/\s+/)[0]
  if (explicit && !['presentation', 'none', 'generic'].includes(explicit)) return explicit
  if (n.tag === 'input') return n.attrs['type'] === 'hidden' ? null : INPUT_ROLE[(n.attrs['type'] ?? 'text').toLowerCase()] ?? 'textbox'
  if (n.tag === 'textarea') return 'textbox'
  if (n.tag === 'select') return 'size' in n.attrs && Number(n.attrs['size']) > 1 || 'multiple' in n.attrs ? 'listbox' : 'combobox'
  if (n.tag === 'button') return 'button'
  if (n.tag === 'a' && 'href' in n.attrs) return 'link'
  return null
}

export function controlsOf(html: string): Control[] {
  const root = parseHtml(html)
  const byId = new Map<string, Node>(), labelFor = new Map<string, string>()
  walk(root, (n) => { if (n.attrs['id']) byId.set(n.attrs['id'], n); if (n.tag === 'label' && n.attrs['for']) labelFor.set(n.attrs['for'], textOf(n)) })
  const hidden = (n: Node): boolean => { for (let p: Node | null = n; p; p = p.parent) if ('hidden' in p.attrs || p.attrs['aria-hidden'] === 'true') return true; return false }
  const scopeOf = (n: Node): string => {
    const parts: string[] = []
    for (let p = n.parent; p; p = p.parent) {
      const legend = p.tag === 'fieldset' ? p.kids.find((k) => k.tag === 'legend') : undefined
      const named = p.attrs['aria-label'] ?? (legend && textOf(legend))
      if (['form', 'dialog', 'nav', 'main', 'fieldset', 'section'].includes(p.tag) || p.attrs['role'] === 'dialog') parts.unshift(`${p.attrs['role'] ?? p.tag}${named ? ` "${named}"` : ''}`)
    }
    return parts.join(' > ')
  }
  const nameOf = (n: Node, role: string): string => {
    if (n.attrs['aria-label']) return squeeze(n.attrs['aria-label'])
    const by = n.attrs['aria-labelledby']?.split(/\s+/).map((id) => { const ref = byId.get(id); return ref ? textOf(ref) : '' }).join(' ').trim()
    if (by) return squeeze(by)
    const id = n.attrs['id']
    const labelled = id ? labelFor.get(id) : undefined
    if (labelled !== undefined) return labelled
    for (let p = n.parent; p; p = p.parent) if (p.tag === 'label') return textOf({ ...p, kids: p.kids.filter((k) => k !== n) })
    if (['button', 'link', 'tab', 'menuitem', 'switch'].includes(role) && n.tag !== 'input') { const t = textOf(n); if (t) return t }
    return squeeze(n.attrs['value'] && n.tag === 'input' && role === 'button' ? n.attrs['value'] : n.attrs['placeholder'] ?? n.attrs['title'] ?? textOf(n))
  }
  const out: Control[] = []
  walk(root, (n) => {
    const role = roleOf(n)
    if (!role || hidden(n)) return
    const field = n.attrs['name'] ?? n.attrs['data-field'] ?? (['input', 'textarea', 'select'].includes(n.tag) ? n.attrs['id'] : undefined)
    out.push({ scope: scopeOf(n), role, name: nameOf(n, role), ...(field ? { field } : {}) })
  })
  return out
}

export const lockFeature = (id: string, title: string, screen: string, html: string): Feature => ({ id, title, screen, controls: controlsOf(html) })

const label = (c: Control): string => `${c.role} "${c.name}"${c.field ? ` (field "${c.field}")` : ''}${c.scope ? ` in ${c.scope}` : ''}`

export function verifyLock(map: FeatureMap, screens: Record<string, string | undefined>): { ok: boolean; failures: Failure[]; added: Control[]; report: string } {
  const failures: Failure[] = [], added: Control[] = []
  for (const f of map.features) {
    const html = screens[f.screen]
    if (html === undefined) { failures.push({ feature: f.id, screen: f.screen, kind: 'no-screen', control: { scope: '', role: '', name: '' }, message: `screen "${f.screen}" for feature ${f.id} was not rendered` }); continue }
    const now = controlsOf(html)
    const parity = nonVacuousMatch(f.controls, now)
    if (parity.verdict === 'VACUOUS') {
      const message = `VACUOUS lock for feature ${f.id}, screen ${f.screen}: ${parity.why}`
      failures.push({ feature: f.id, screen: f.screen, kind: 'vacuous', control: { scope: '', role: '', name: '' }, message })
      continue
    }
    const used = new Set<number>()
    const find = (pred: (c: Control) => boolean): number => now.findIndex((c, i) => !used.has(i) && pred(c))
    for (const c of f.controls) {
      const same = (x: Control): boolean => x.scope === c.scope && x.role === c.role
      let i = find((x) => same(x) && (c.field ? x.field === c.field && x.name === c.name : x.name === c.name))
      if (i >= 0) { used.add(i); continue }
      const fail = (kind: Failure['kind'], message: string): void => { failures.push({ feature: f.id, screen: f.screen, kind, control: c, message: `${message} [feature ${f.id}, screen ${f.screen}]` }) }
      if (c.field && (i = find((x) => same(x) && x.field === c.field)) >= 0) { used.add(i); fail('renamed-label', `RENAMED label of field "${c.field}": locked "${c.name}", now "${now[i]?.name}"`) }
      else if ((i = find((x) => same(x) && x.name === c.name && Boolean(c.field))) >= 0) { used.add(i); fail('renamed-field', `RENAMED field ${c.role} "${c.name}": locked "${c.field}", now "${now[i]?.field ?? '(none)'}"`) }
      else if ((i = find((x) => x.role === c.role && x.name === c.name && (!c.field || x.field === c.field))) >= 0) { used.add(i); fail('moved', `MOVED ${label(c)}: now in ${now[i]?.scope || '(top level)'}`) }
      else fail('missing', `MISSING ${label(c)}`)
    }
    for (const [i, c] of now.entries()) { if (!used.has(i)) added.push(c) }
  }
  return { ok: failures.length === 0, failures, added, report: failures.map((x) => x.message).join('\n') }
}

/** Compare an incumbent screen to its rewrite: PASS only when the control trees are equal AND non-empty; two empty screens are VACUOUS. */
export const compareScreens = (incumbentHtml: string, rewriteHtml: string): ReturnType<typeof nonVacuousMatch> =>
  nonVacuousMatch(controlsOf(incumbentHtml), controlsOf(rewriteHtml))

export const toJson = (m: FeatureMap): string => `${JSON.stringify(m, null, 2)}\n`
