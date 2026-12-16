// Required literals of a regex: for each top-level alternative, the longest run of plain characters that every match
// must contain. A file that contains none of them cannot match, so the costly regex is skipped with a fast
// String#includes. Returns null when some alternative has no usable literal (then the regex must always run).

const META = new Set(['.', '^', '$', '|', '(', ')', '[', ']', '{', '}', '*', '+', '?', '\\']);
const QUANT_OPTIONAL = new Set(['?', '*']);
const ESCAPED_LITERAL = /[.^$|()[\]{}*+?\\/\-\s'"`:#@!%&,;<=>~]/;

function splitTop(source: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inClass = false;
  let cur = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i] ?? '';
    if (c === '\\') { cur += c + (source[i + 1] ?? ''); i++; continue; }
    if (inClass) { if (c === ']') inClass = false; cur += c; continue; }
    if (c === '[') inClass = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '|' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** Every mandatory literal run at the top level of one alternative, lowercased, in order. */
function runsOf(alt: string): string[] {
  const runs: string[] = [];
  let run = '';
  const end = (): void => { if (run) runs.push(run.toLowerCase()); run = ''; };
  for (let i = 0; i < alt.length; i++) {
    const c = alt[i] ?? '';
    const next = alt[i + 1] ?? '';
    if (c === '(' || c === '[') {
      end();
      // skip the group or class; a following quantifier applies to it
      let depth = 0;
      let inClass = false;
      for (; i < alt.length; i++) {
        const d = alt[i] ?? '';
        if (d === '\\') { i++; continue; }
        if (inClass) { if (d === ']') { inClass = false; if (depth === 0) break; } continue; }
        if (d === '[') { inClass = true; continue; }
        if (d === '(') depth++;
        else if (d === ')' && --depth === 0) break;
      }
      if (QUANT_OPTIONAL.has(alt[i + 1] ?? '') || alt[i + 1] === '{') { i++; if (alt[i] === '{') i = alt.indexOf('}', i); }
      continue;
    }
    if (c === '{') {
      // a {m,n} quantifier: skip it whole (its digits are not text)
      const close = alt.indexOf('}', i);
      end();
      if (close > 0) i = close;
      continue;
    }
    let lit: string | null = null;
    let width = 1;
    if (c === '\\') {
      lit = ESCAPED_LITERAL.test(next) && next !== '' ? next : null;
      if (/\s/.test(next)) lit = null;
      width = 2;
    } else if (!META.has(c)) {
      lit = c;
    }
    const q = alt[i + width] ?? '';
    if (lit === null) { end(); i += width - 1; continue; }
    if (QUANT_OPTIONAL.has(q) || q === '{') { end(); i += width - 1; continue; }
    run += lit;
    i += width - 1;
    if (q === '+') end();
  }
  end();
  return runs;
}

function longestRun(alt: string): string {
  let best = '';
  for (const r of runsOf(alt)) if (r.length > best.length) best = r;
  return best;
}

export function requiredLiterals(source: string, minLength = 3): string[] | null {
  const lits: string[] = [];
  for (const alt of splitTop(source)) {
    const run = longestRun(alt).trim();
    if (run.length < minLength) return null;
    lits.push(run);
  }
  return lits;
}

/**
 * Every mandatory run (trimmed, `minLength`+ characters) of each top-level alternative, longest first. A text can
 * match an alternative only if it holds all of that alternative's runs. Null when some alternative has none.
 */
export function requiredRuns(source: string, minLength = 3): string[][] | null {
  const alts: string[][] = [];
  for (const alt of splitTop(source)) {
    const runs = [...new Set(runsOf(alt).map((r) => r.trim()).filter((r) => r.length >= minLength))];
    if (!runs.length) return null;
    alts.push(runs.toSorted((a, b) => b.length - a.length));
  }
  return alts;
}
