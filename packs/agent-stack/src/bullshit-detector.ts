// SISO bullshit detector: a $0, zero-token, deterministic T0 cantrip. Static scan of markdown, specs or a PR diff for four tells:
//   unsourced-multiplier  a bare 10x / 100x / 1000x claim with no [MEASURED: ...] or [DERIVED: ...] tag on its line or paragraph
//   slop                  hype words and filler tells ("delve", "tapestry", "in conclusion", ...)
//   stop-word             phrases that freeze an autonomous agent ("wait for approval", ...)
//   fake-tier             proof claimed on a mock or fake ("proven via mock", "verified with fakeDb")
// Fenced code blocks and inline code spans are skipped: quoting a phrase is not claiming it.
import { must } from './must.ts'

export type Rule = 'unsourced-multiplier' | 'slop' | 'stop-word' | 'fake-tier'
export type BsFinding = { file: string; line: number; rule: Rule; match: string }

export const RULES: Rule[] = ['unsourced-multiplier', 'slop', 'stop-word', 'fake-tier']
const MULTIPLIER_RE = /(?<![\w.])(\d{1,3}(?:,\d{3})+|\d{2,6})\s?[x×](?![\w\d])/g
const SOURCE_TAG_RE = /\[(?:MEASURED|DERIVED):/
/** Marketing fluff is refused in prose; a spell states bounds and commands instead. */
export const HYPE_RE = new RegExp(
  String.raw`\b(revolutionary|game-?chang\w*|ground-?breaking|cutting-edge|supercharg\w*|turbo-?charg\w*|unleash\w*|magical(?:ly)?|` +
  String.raw`seamless(?:ly)?|world-class|best-in-class|next-level|blazing(?:ly)?|effortless(?:ly)?|10x engineer|state-of-the-art|mind-?blowing|` +
  String.raw`paradigm-shift\w*)\b`, 'i')
const SLOP_RE = /\b(?:it(?:'s| is) (?:important|worth) (?:to note|noting)|in conclusion|delv(?:e|es|ed|ing)|tapestry)\b/i
const STOP_RE = /\b(?:wait for (?:the )?(?:user'?s? )?(?:approval|confirmation|sign-?off)|ask the user before|get (?:explicit )?sign-?off before)\b/i
const FAKE_RE = new RegExp(
  String.raw`\b(?:proven|proved|verified|validated|tested|passes?)\s+(?:via|with|using|against|on)\s+(?:an?\s+|the\s+)?(?:mocks?|mocked|` +
  String.raw`fake\w*|stubs?|stubbed|in-memory (?:db|store|database))\b`, 'i')

/** Replace inline code spans with spaces so column and length survive but their text is not scanned. */
const blankCode = (line: string) => line.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length))

/** Scan text. `diff` keeps only added lines ("+..."), the way a PR diff is read. Line numbers refer to the input. */
export function scanText(text: string, file = '<input>', opts: { diff?: boolean } = {}): BsFinding[] {
  const out: BsFinding[] = []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let fence = false
  let para: { start: number; tagged: boolean; hits: { line: number; match: string }[] } = { start: 0, tagged: false, hits: [] }
  const flush = () => {
    if (!para.tagged) for (const h of para.hits) out.push({ file, line: h.line, rule: 'unsourced-multiplier', match: h.match })
    para = { start: 0, tagged: false, hits: [] }
  }
  for (const [i, raw] of lines.entries()) {
    const n = i + 1
    let line = raw
    if (opts.diff) {
      if (!line.startsWith('+') || line.startsWith('+++')) { flush(); continue }
      line = line.slice(1)
    }
    if (/^\s*(?:```|~~~)/.test(line)) { fence = !fence; flush(); continue }
    if (fence) continue
    if (line.trim() === '') { flush(); continue }
    if (SOURCE_TAG_RE.test(line)) para.tagged = true
    const prose = blankCode(line)
    // A bare identifier line ("name: 100x-roi", "# 100x-roi") names a thing; it claims nothing.
    const ident = /^(?:name:\s*|#\s+)\S+\s*$/.test(line)
    if (!ident) for (const m of prose.matchAll(MULTIPLIER_RE)) if (Number(must(m[1]).replace(/,/g, '')) >= 10) para.hits.push({ line: n, match: m[0].trim() })
    const slop = SLOP_RE.exec(prose) ?? HYPE_RE.exec(prose)
    if (slop) out.push({ file, line: n, rule: 'slop', match: slop[0] })
    const stop = STOP_RE.exec(prose)
    if (stop) out.push({ file, line: n, rule: 'stop-word', match: stop[0] })
    const fake = FAKE_RE.exec(prose)
    if (fake) out.push({ file, line: n, rule: 'fake-tier', match: fake[0] })
  }
  flush()
  return out.toSorted((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))
}
