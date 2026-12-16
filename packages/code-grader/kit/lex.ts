// A small TypeScript lexer that finds comment and string spans (quotes, templates with nested `${}`, regex literals)
// and returns three same-length views: code (all blanked), noComments (strings kept), noStrings (comments kept).
// Regex literal bodies are blanked in every view: a pattern is not data, so scanners never match their own rules. Newlines are kept, so an index
// in any view maps to the same line in the source. Quote delimiters stay so `x('')` still reads as a call.
interface Lexed { readonly code: string; readonly noComments: string; readonly noStrings: string }

interface Span { readonly start: number; readonly end: number; readonly kind: 'comment' | 'string' | 'regex' }

const REGEX_AFTER = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await']);
const WORD = /[\w$]/;

function blank(s: string): string {
  return s.replace(/[^\n]/g, ' ');
}

function scanQuote(src: string, i: number, q: string): number {
  let j = i + 1;
  while (j < src.length) {
    const c = src.charAt(j);
    if (c === '\\') j += 2;
    else if (c === q || c === '\n') return c === q ? j : j - 1;
    else j += 1;
  }
  return src.length - 1;
}

function scanRegex(src: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src.charAt(j);
    if (c === '\n') return -1;
    if (c === '\\') j += 2;
    else {
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        let k = j + 1;
        while (k < src.length && /[a-z]/.test(src.charAt(k))) k += 1;
        return k - 1;
      }
      j += 1;
    }
  }
  return -1;
}

/** Scans template text from `i` (just after a backtick or a closing `}`); returns the index of the closing tick or `${`. */
function scanTemplate(src: string, i: number): { readonly end: number; readonly subst: boolean } {
  let j = i;
  while (j < src.length) {
    const c = src.charAt(j);
    if (c === '\\') j += 2;
    else if (c === '`') return { end: j, subst: false };
    else if (c === '$' && src.charAt(j + 1) === '{') return { end: j, subst: true };
    else j += 1;
  }
  return { end: src.length, subst: false };
}

function findSpans(src: string): Span[] {
  const spans: Span[] = [];
  const resume: number[] = [];
  let depth = 0;
  let lastSig = '';
  let lastWord = '';
  let i = 0;
  const template = (from: number): number => {
    const t = scanTemplate(src, from);
    if (t.end > from) spans.push({ start: from, end: t.end, kind: 'string' });
    if (t.subst) {
      resume.push(depth);
      depth += 1;
      lastSig = '{';
      return t.end + 2;
    }
    lastSig = '`';
    return t.end + 1;
  };
  while (i < src.length) {
    const c = src.charAt(i);
    const next = src.charAt(i + 1);
    if (c === '/' && next === '/') {
      const nl = src.indexOf('\n', i);
      const end = nl < 0 ? src.length : nl;
      spans.push({ start: i, end, kind: 'comment' });
      i = end;
    } else if (c === '/' && next === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close < 0 ? src.length : close + 2;
      spans.push({ start: i, end, kind: 'comment' });
      i = end;
    } else if (c === '"' || c === "'") {
      const end = scanQuote(src, i, c);
      if (end > i + 1) spans.push({ start: i + 1, end, kind: 'string' });
      lastSig = c;
      i = end + 1;
    } else if (c === '`') {
      i = template(i + 1);
    } else if (c === '/' && (REGEX_AFTER.has(lastSig) || REGEX_WORDS.has(lastWord))) {
      const end = scanRegex(src, i);
      if (end < 0) {
        lastSig = '/';
        i += 1;
      } else {
        spans.push({ start: i + 1, end: end + 1, kind: 'regex' });
        lastSig = '/';
        lastWord = '';
        i = end + 1;
      }
    } else if (c === '{') {
      depth += 1;
      lastSig = c;
      lastWord = '';
      i += 1;
    } else if (c === '}') {
      depth -= 1;
      if (resume.length > 0 && resume.at(-1) === depth) {
        resume.pop();
        i = template(i + 1);
      } else {
        lastSig = c;
        lastWord = '';
        i += 1;
      }
    } else if (WORD.test(c)) {
      let j = i + 1;
      while (j < src.length && WORD.test(src.charAt(j))) j += 1;
      lastWord = src.slice(i, j);
      lastSig = 'a';
      i = j;
    } else {
      if (c !== ' ' && c !== '\n' && c !== '\t' && c !== '\r') {
        lastSig = c;
        lastWord = '';
      }
      i += 1;
    }
  }
  return spans;
}

function build(src: string, spans: readonly Span[], keep: (s: Span) => boolean): string {
  const parts: string[] = [];
  let at = 0;
  for (const s of spans) {
    if (keep(s)) continue;
    parts.push(src.slice(at, s.start), blank(src.slice(s.start, s.end)));
    at = s.end;
  }
  parts.push(src.slice(at));
  return parts.join('');
}

export function lex(src: string): Lexed {
  const spans = findSpans(src);
  return {
    code: build(src, spans, () => false),
    noComments: build(src, spans, (s) => s.kind === 'string'),
    noStrings: build(src, spans, (s) => s.kind === 'comment'),
  };
}
