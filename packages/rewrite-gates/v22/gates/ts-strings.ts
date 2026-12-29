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

function decodeEscape(src: string, backslash: number): { readonly ch: string; readonly next: number } {
  const e = src[backslash + 1] ?? '';
  if (e === 'x') {
    const hex = src.slice(backslash + 2, backslash + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      return { ch: String.fromCharCode(Number.parseInt(hex, 16)), next: backslash + 4 };
    }
  } else if (e === 'u') {
    if (src[backslash + 2] === '{') {
      const close = src.indexOf('}', backslash + 3);
      if (close > backslash + 3) {
        const hex = src.slice(backslash + 3, close);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const cp = Number.parseInt(hex, 16);
          if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: close + 1 };
        }
      }
    } else {
      const hex = src.slice(backslash + 2, backslash + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { ch: String.fromCharCode(Number.parseInt(hex, 16)), next: backslash + 6 };
      }
    }
  }
  return { ch: e, next: backslash + 2 };
}

function readQuoted(src: string, start: number, quote: string): { readonly text: string; readonly end: number } {
  let text = '';
  let run = start + 1;
  for (let i = start + 1; i < src.length; i += 1) {
    const c = src[i] ?? '';
    if (c === '\\') {
      if (i > run) text += src.slice(run, i);
      const esc = decodeEscape(src, i);
      text += esc.ch;
      run = esc.next;
      i = esc.next - 1;
    } else if (c === quote || c === '\n') {
      if (i > run) text += src.slice(run, i);
      return { text, end: i + 1 };
    }
  }
  if (src.length > run) text += src.slice(run);
  return { text, end: src.length };
}

function readTemplate(src: string, start: number): { readonly text: string; readonly end: number } {
  let text = '';
  let run = start + 1;
  for (let i = start + 1; i < src.length; i += 1) {
    const c = src[i] ?? '';
    if (c === '\\') {
      if (i > run) text += src.slice(run, i);
      const esc = decodeEscape(src, i);
      text += esc.ch;
      run = esc.next;
      i = esc.next - 1;
    } else if (c === '`') {
      if (i > run) text += src.slice(run, i);
      return { text, end: i + 1 };
    } else if (c === '$' && src[i + 1] === '{') {
      if (i > run) text += src.slice(run, i);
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
      run = j;
      i = j - 1;
    }
  }
  if (src.length > run) text += src.slice(run);
  return { text, end: src.length };
}

export function extractStrings(src: string, mask?: string[]): StringLit[] {
  const out: StringLit[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? '';
    const n = src[i + 1] ?? '';
    const start = i;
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
    } else { i += 1; continue; }
    if (mask) {
      const quote = c === "'" || c === '"' || c === '`';
      for (let j = start + Number(quote); j < i - Number(quote); j++) if (mask[j] !== '\n') mask[j] = ' ';
    }
  }
  return out;
}
