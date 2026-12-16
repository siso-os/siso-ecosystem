// Tiny deterministic lexer: pulls every string and template literal out of TS/JS source, skipping comments and
// regex literals. Template `${...}` holes become `$X` so SQL and URL shapes survive. Not a parser; good enough to
// read SQL text and fetch() URLs without a TypeScript dependency.

export interface StringLit {
  readonly text: string;
  readonly offset: number;
  readonly template: boolean;
}

const REGEX_PREV = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '']);

function prevSignificant(src: string, i: number): string {
  for (let j = i - 1; j >= 0; j -= 1) {
    const c = src[j] ?? '';
    if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') return c;
  }
  return '';
}

function skipRegex(src: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\\') i += 1;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return i + 1;
    else if (c === '\n') return i;
  }
  return src.length;
}

function readQuoted(src: string, start: number, quote: string): { readonly text: string; readonly end: number } {
  let text = '';
  for (let i = start + 1; i < src.length; i += 1) {
    const c = src[i] ?? '';
    if (c === '\\') {
      text += src[i + 1] ?? '';
      i += 1;
    } else if (c === quote || c === '\n') return { text, end: i + 1 };
    else text += c;
  }
  return { text, end: src.length };
}

function readTemplate(src: string, start: number): { readonly text: string; readonly end: number } {
  let text = '';
  for (let i = start + 1; i < src.length; i += 1) {
    const c = src[i] ?? '';
    if (c === '\\') {
      text += src[i + 1] ?? '';
      i += 1;
    } else if (c === '`') return { text, end: i + 1 };
    else if (c === '$' && src[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < src.length && depth > 0) {
        const d = src[j];
        if (d === '{') depth += 1;
        else if (d === '}') depth -= 1;
        else if (d === '`') j = readTemplate(src, j).end - 1;
        else if (d === "'" || d === '"') j = readQuoted(src, j, d).end - 1;
        j += 1;
      }
      text += '$X';
      i = j - 1;
    } else text += c;
  }
  return { text, end: src.length };
}

export function extractStrings(src: string): StringLit[] {
  const out: StringLit[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? '';
    const n = src[i + 1] ?? '';
    if (c === '/' && n === '/') {
      const e = src.indexOf('\n', i);
      i = e < 0 ? src.length : e;
    } else if (c === '/' && n === '*') {
      const e = src.indexOf('*/', i + 2);
      i = e < 0 ? src.length : e + 2;
    } else if (c === '/' && REGEX_PREV.has(prevSignificant(src, i))) {
      i = skipRegex(src, i);
    } else if (c === "'" || c === '"') {
      const r = readQuoted(src, i, c);
      out.push({ text: r.text, offset: i, template: false });
      i = r.end;
    } else if (c === '`') {
      const r = readTemplate(src, i);
      out.push({ text: r.text, offset: i, template: true });
      i = r.end;
    } else i += 1;
  }
  return out;
}
