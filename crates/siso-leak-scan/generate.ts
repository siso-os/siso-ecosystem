// Maintainer-only refresh with the reference Node runtime. Neither cargo
// nor the executable invokes Node. Hangul decomposition is algorithmic.
import { writeFileSync } from 'node:fs'
import { LICENSE_TRAPS } from '../../packages/radar/license-deny.api.ts'

const rows: Array<{ start: number; end: number; pair: string }> = []
for (let n = 128; n <= 0x10ffff; n++) {
  if (n >= 0xac00 && n < 0xd7a4) continue
  const c = String.fromCodePoint(n)
  const k = c.normalize('NFKC')
  const d = c.normalize('NFKD').replace(/\p{M}/gu, '')
  const invisible = /\p{Default_Ignorable_Code_Point}/u.test(c)
  if (k !== c || d !== c || invisible) {
    // '=' means the original scalar. Hex keeps invisible and bidi controls out of source.
    const encode = (s: string): string => s === c ? '=' : Array.from(s, (v) => (v.codePointAt(0) ?? 0).toString(16)).join(',') || '-'
    const pair = [encode(invisible ? '' : k), encode(d)].join('\t')
    const prev = rows.at(-1)
    if (prev && prev.end === n - 1 && prev.pair === pair) prev.end = n
    else rows.push({ start: n, end: n, pair })
  }
}
writeFileSync(new URL('src/unicode.tsv', import.meta.url), rows.map(({ start, end, pair }) =>
  [start.toString(16) + (end === start ? '' : '-' + end.toString(16)), pair].join('\t')).join('\n') + '\n')
writeFileSync(new URL('src/traps.tsv', import.meta.url), LICENSE_TRAPS.map(t =>
  [t.id, t.license, t.kind, ...t.match].join('\t')).join('\n') + '\n')
