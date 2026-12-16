// Unsourced numbers in prose: a multiplier, a speed bound or a percentage must carry its grade on the same line or the
// next. The rule lives here so the gates (v2 docs rule) and bin/siso-unsourced-numbers.ts share one implementation.
// Claim shapes: `10x` `4,029x` `10-30x` `1.5×`; `<5 ms` `≤ 2 s`; `99%`. Inline code, fenced blocks and HTML comments
// are not scanned (they quote a claim, they do not make it).
export interface Finding { file: string; line: number; claim: string; kind: 'multiplier' | 'bound' | 'percent' | 'empty-grade' | 'retired'; message: string }
export interface Retired { id: string; pattern: string; reason: string }

const MULTIPLIER = /(?<![\w.])\d[\d,]*(?:\.\d+)?(?:\s*[-–]\s*\d[\d,]*(?:\.\d+)?)?\s*[x×](?![\w])/giu;
const BOUND = /(?:<=?|≤|&lt;)\s*\d[\d,]*(?:\.\d+)?\s*(?:ns|µs|us|ms|s|sec|secs|seconds?|min|mins|minutes?|h|hours?)(?![\w])/giu;
const PERCENT = /(?<![\w.])\d[\d,]*(?:\.\d+)?\s*%/gu;
const GRADE = /\[(MEASURED|PRIMARY|DERIVED|VENDOR_CLAIM|UNVERIFIED)(?::\s*([^\]]*))?\]/gu;
const NEEDS_REF = new Set(['MEASURED', 'PRIMARY', 'DERIVED']);

/** Replace code spans and HTML comments with spaces of the same length so columns and lines stay put. */
function maskInline(line: string): string {
  return line.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length)).replace(/<!--.*?-->/g, (m) => ' '.repeat(m.length));
}

interface Tags { good: boolean; empty: string[] }
function tagsOf(...lines: (string | undefined)[]): Tags {
  let good = false;
  const empty: string[] = [];
  for (const l of lines) {
    if (l === undefined) continue;
    for (const m of l.matchAll(GRADE)) {
      const grade = m[1] ?? '';
      if (NEEDS_REF.has(grade) && !(m[2] ?? '').trim()) empty.push(grade);
      else good = true;
    }
  }
  return { good, empty };
}

export function lintText(text: string, file: string, retired: readonly Retired[] = []): Finding[] {
  const out: Finding[] = [];
  const lines = text.split(/\r?\n/);
  let fenced = false;
  let comment = false;
  const scan = lines.map((raw) => {
    if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; return ''; }
    if (fenced) return '';
    let l = raw;
    if (comment) { const end = l.indexOf('-->'); if (end < 0) return ''; l = ' '.repeat(end + 3) + l.slice(end + 3); comment = false; }
    const open = l.lastIndexOf('<!--');
    if (open >= 0 && l.indexOf('-->', open) < 0) { comment = true; l = l.slice(0, open); }
    return maskInline(l);
  });
  for (const [i, l] of scan.entries()) {
    if (!l.trim()) continue;
    const tags = tagsOf(lines[i] === undefined ? undefined : maskInline(lines[i] ?? ''), scan[i + 1] === undefined ? undefined : maskInline(lines[i + 1] ?? ''));
    const claims: Pick<Finding, 'claim' | 'kind'>[] = [];
    for (const [rx, kind] of [[MULTIPLIER, 'multiplier'], [BOUND, 'bound'], [PERCENT, 'percent']] as const) {
      for (const m of l.matchAll(rx)) claims.push({ claim: m[0].trim(), kind });
    }
    if (claims.length && !tags.good) {
      for (const c of claims) {
        const e = tags.empty[0];
        out.push({ file, line: i + 1, claim: c.claim, kind: e ? 'empty-grade' : c.kind, message: e ? `"${c.claim}" has [${e}] with no receipt after the colon` : `"${c.claim}" has no [MEASURED: <receipt>] / [PRIMARY: <locator>] / [DERIVED: <formula>] / [VENDOR_CLAIM] / [UNVERIFIED] tag on this line or the next` });
      }
    }
    for (const r of retired) {
      if (new RegExp(r.pattern, 'iu').test(l)) out.push({ file, line: i + 1, claim: r.id, kind: 'retired', message: `retired claim ${r.id}: ${r.reason}` });
    }
  }
  return out;
}
