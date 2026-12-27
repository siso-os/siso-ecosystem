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
const HAS_DIGIT = /\d/;
const FENCE = /^\s*(```|~~~)/;
const INLINE_CODE = /`[^`]*`/g;
const INLINE_COMMENT = /<!--.*?-->/g;
const CLAIM_PATTERNS: readonly (readonly [RegExp, 'multiplier' | 'bound' | 'percent'])[] = [
  [MULTIPLIER, 'multiplier'],
  [BOUND, 'bound'],
  [PERCENT, 'percent'],
];
const RETIRED_RX_CAP = 512;
const retiredRxCache = new Map<string, RegExp>();

function compileRetired(pattern: string): RegExp {
  const hit = retiredRxCache.get(pattern);
  if (hit) return hit;
  const rx = new RegExp(pattern, 'iu');
  if (retiredRxCache.size >= RETIRED_RX_CAP) {
    const oldest = retiredRxCache.keys().next().value;
    if (oldest !== undefined) retiredRxCache.delete(oldest);
  }
  retiredRxCache.set(pattern, rx);
  return rx;
}

/** Replace code spans and HTML comments with spaces of the same length so columns and lines stay put. */
function maskInline(line: string): string {
  let out = line;
  if (out.includes('`')) out = out.replace(INLINE_CODE, (m) => ' '.repeat(m.length));
  if (out.includes('<!--')) out = out.replace(INLINE_COMMENT, (m) => ' '.repeat(m.length));
  return out;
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
    if (FENCE.test(raw)) { fenced = !fenced; return ''; }
    if (fenced) return '';
    let l = raw;
    if (comment) { const end = l.indexOf('-->'); if (end < 0) return ''; l = ' '.repeat(end + 3) + l.slice(end + 3); comment = false; }
    const open = l.lastIndexOf('<!--');
    if (open >= 0 && l.indexOf('-->', open) < 0) { comment = true; l = l.slice(0, open); }
    return maskInline(l);
  });
  let retiredRx: readonly { id: string; reason: string; rx: RegExp }[] | undefined;
  for (const [i, l] of scan.entries()) {
    if (!l.trim()) continue;
    let claims: Pick<Finding, 'claim' | 'kind'>[] | undefined;
    if (HAS_DIGIT.test(l)) {
      for (const [rx, kind] of CLAIM_PATTERNS) {
        for (const m of l.matchAll(rx)) (claims ??= []).push({ claim: m[0].trim(), kind });
      }
    }
    const tags = claims
      ? tagsOf(
        lines[i] === undefined ? undefined : maskInline(lines[i] ?? ''),
        scan[i + 1] === undefined ? undefined : maskInline(scan[i + 1] ?? ''),
      )
      : undefined;
    if (claims && tags && !tags.good) {
      for (const c of claims) {
        const e = tags.empty[0];
        out.push({ file, line: i + 1, claim: c.claim, kind: e ? 'empty-grade' : c.kind, message: e ? `"${c.claim}" has [${e}] with no receipt after the colon` : `"${c.claim}" has no [MEASURED: <receipt>] / [PRIMARY: <locator>] / [DERIVED: <formula>] / [VENDOR_CLAIM] / [UNVERIFIED] tag on this line or the next` });
      }
    }
    if (retired.length > 0) {
      retiredRx ??= retired.map((r) => ({ id: r.id, reason: r.reason, rx: compileRetired(r.pattern) }));
      for (const r of retiredRx) {
        if (r.rx.test(l)) out.push({ file, line: i + 1, claim: r.id, kind: 'retired', message: `retired claim ${r.id}: ${r.reason}` });
      }
    }
  }
  return out;
}
