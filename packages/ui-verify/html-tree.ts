// HTML tree shared by ARIA snapshots and structure locks. Scripts, styles and comments are dropped.
export interface Node { tag: string; attrs: Record<string, string>; kids: Node[]; text: string; parent: Node | null }
const VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link', 'source', 'area', 'col', 'wbr'])
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const decodeEnt = (s: string): string => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => e[0] === '#'
  ? String.fromCodePoint(e.charAt(1).toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
  : ENT[e.toLowerCase()] ?? m)
export const squeeze = (s: string): string => decodeEnt(s).replace(/\s+/g, ' ').trim()

// Keep raw values for lexical checks. The tree decodes entities for accessible names.
export function* htmlAttributes(source: string): Generator<[string, string]> {
  for (const a of source.matchAll(/([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    yield [(a[1] ?? '').toLowerCase(), a[2] ?? a[3] ?? a[4] ?? '']
  }
}

export function parseHtml(html: string): Node {
  const root: Node = { tag: '#root', attrs: {}, kids: [], text: '', parent: null }
  let cur = root
  const re = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/gi
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m[2]) { // closing tag: pop to the nearest matching open element
      const t = m[2].toLowerCase()
      for (let n: Node | null = cur; n && n !== root; n = n.parent) if (n.tag === t) { cur = n.parent ?? root; break }
    } else if (m[3]) {
      const tag = m[3].toLowerCase(), attrs: Record<string, string> = {}
      for (const [key, value] of htmlAttributes(m[4] ?? '')) attrs[key] = decodeEnt(value)
      const n: Node = { tag, attrs, kids: [], text: '', parent: cur }
      cur.kids.push(n)
      if (!VOID.has(tag) && !(m[0] ?? '').endsWith('/>')) cur = n
    } else if (m[5]) cur.kids.push({ tag: '#text', attrs: {}, kids: [], text: m[5], parent: cur })
  }
  return root
}

export const raw = (n: Node): string => (n.tag === '#text' ? n.text : n.kids.map(raw).join(''))
export const textOf = (n: Node): string => squeeze(raw(n))
export const walk = (n: Node, f: (n: Node) => void): void => { f(n); for (const k of n.kids) walk(k, f) }
