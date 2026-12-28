// Text with everything that cannot change at load time blanked to spaces (newlines kept, so offsets and line numbers
// stay put). Code keeps only code: comments, string and regex literals and a template's static text go blank, while a
// template's ${...} expressions stay, since that is where a clock or a random value enters prompt text. Markdown loses
// fenced blocks and inline code spans: they quote a command, they do not run it.

const REGEX_AFTER = /[(,=:[!&|?{};+\-*%<>~^]/;
const REGEX_KEYWORD = /\b(?:return|typeof|case|in|of|void|yield|await|delete)\s*$/;

export function maskCode(src: string, python = false): string {
  const out = src.split('');
  const blank = (a: number, b: number): void => {
    for (let k = a; k < b && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const holes: { depth: number; quote: string }[] = [];
  let depth = 0;
  let last = '';
  const template = (from: number, quote = '`'): number => {
    let j = from;
    while (j < src.length && !src.startsWith(quote, j)) {
      if (src[j] === '\\') j += 2;
      else if (python && src.startsWith('{{', j)) j += 2;
      else if (python ? src[j] === '{' : src.startsWith('${', j)) {
        blank(from, j);
        holes.push({ depth, quote });
        if (python) return j + 1;
        return j + 2;
      } else j++;
    }
    blank(from, j);
    if (python && j < out.length) out[j] = ')';
    return j + quote.length;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? '';
    const n = src[i + 1] ?? '';
    if (python && c === '#') {
      const end = src.indexOf('\n', i);
      blank(i, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end;
    } else if (!python && c === '/' && (n === '/' || n === '*')) {
      const e = n === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2);
      const end = e < 0 ? src.length : n === '/' ? e : e + 2;
      blank(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      const quote = python && src.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      if (python && /\b(?:fr?|rf)$/i.test(src.slice(Math.max(0, i - 3), i))) {
        // Keep a multiline f-string inside the same expression when finding the end of a field.
        out[i] = '(';
        i = template(i + quote.length, quote);
        continue;
      }
      let j = i + quote.length;
      while (j < src.length && !src.startsWith(quote, j) && (quote.length === 3 || src[j] !== '\n')) j += src[j] === '\\' ? 2 : 1;
      if (!/^(?:system|messages|prompt|instructions)$/i.test(src.slice(i + 1, j)) || !/^\s*:/.test(src.slice(j + 1))) blank(i + 1, j);
      i = j + quote.length;
      last = c;
    } else if (c === '`') {
      i = template(i + 1);
      last = '`';
    } else if (!python && c === '/' && (last === '' || REGEX_AFTER.test(last) || REGEX_KEYWORD.test(src.slice(Math.max(0, i - 8), i)))) {
      let j = i + 1;
      let cls = false;
      while (j < src.length && src[j] !== '\n' && (cls || src[j] !== '/')) {
        if (src[j] === '\\') j++;
        else if (src[j] === '[') cls = true;
        else if (src[j] === ']') cls = false;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      last = '/';
    } else if (c === '}' && holes.length && holes.at(-1)?.depth === depth) {
      i = template(i + 1, holes.pop()?.quote);
      last = '`';
    } else {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      if (!/\s/.test(c)) last = c;
      i++;
    }
  }
  return out.join('');
}

export function maskMarkdown(text: string): string {
  let fence: string | null = null;
  return text.split('\n').map((l) => {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(l)?.[1] ?? null;
    if (fence !== null) {
      if (f !== null && f[0] === fence[0] && f.length >= fence.length && l.trim() === f) fence = null;
      return ' '.repeat(l.length);
    }
    if (f !== null) {
      fence = f;
      return ' '.repeat(l.length);
    }
    return l.replace(/(`+)(.+?)\1(?!`)/g, (m) => ' '.repeat(m.length));
  }).join('\n');
}

const OPENS = '([{';
const CLOSES = ')]}';
const CONTINUES = /[)\]}.?:+|&,=]/;

/** The end of the top-level statement that starts at `start` in masked code: a `;` outside every bracket and template,
 * or a new line there whose first character does not continue the expression. Masked code keeps a template's backticks
 * and its `${`, so a template line that starts at column 0 (`${new Date()}`) stays inside the statement. A closer with
 * no opener (the statement began mid-expression) is skipped. */
export function extent(code: string, start: number, value = false): number {
  const open: string[] = [];
  for (let i = start; i < code.length; i++) {
    const c = code[i] ?? '';
    const top = open.at(-1);
    if (c === '`') {
      if (top === '`') open.pop();
      else open.push('`');
    } else if (top === '`') {
      if (c === '$' && code[i + 1] === '{') {
        open.push('${');
        i++;
      }
    } else if (OPENS.includes(c)) open.push(c);
    else if (value && !open.length && (CLOSES.includes(c) || c === ',')) return i;
    else if (CLOSES.includes(c)) open.pop();
    else if (c === ';' && !open.length) return i + 1;
    else if (c === '\n' && !open.length) {
      if (value) return i;
      const next = code[i + 1] ?? '';
      if (/\S/.test(next) && !CONTINUES.test(next)) return i;
    }
  }
  return code.length;
}

/** The statement around offset `at` in masked code: back to the last `;`, `{` or `}`, forward to the statement's end. */
export function statement(code: string, at: number): string {
  let from = at;
  while (from > 0 && !';{}'.includes(code[from - 1] ?? '')) from--;
  return code.slice(from, extent(code, at));
}

export function lineOf(text: string, at: number): number {
  let line = 1;
  for (let i = 0; i < at && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}
