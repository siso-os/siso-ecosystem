// The one lexer. Every gate reads code through it, so a word inside a string, a comment, a template or a regex literal
// is never read as code. Offsets are kept: `code` is the source with those contents turned to spaces (newlines kept,
// quotes and delimiters kept), so an offset in `code` is the same offset in the raw text, and a string's value is
// `raw.slice(open + 1, close)` at the quote positions the code text still shows.
// It replaces four copies in the v0.2 kit (poteto-audit/lex, truth/strip, labs-gen/strip, kit-cli/text-util).

/** Comment spans as flat [start, end, start, end, ...] offsets into the raw text. */
export type Spans = number[];

export interface Lexed {
  readonly code: string;
  readonly comments: Spans;
}

/** A JS lex also names its literal bodies (string, template text, regex), so a caller can keep them byte for byte. */
export interface LexedJs extends Lexed {
  readonly literals: Spans;
}

const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);
// Characters after which a `/` starts a regex literal rather than a division.
const REGEX_PREV = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const SPECIAL = /[/'"`{}]/g;
const NL = 10;

const isIdent = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/** Spaces for every character of `s` except newlines. */
export function blank(s: string): string {
  return s.indexOf('\n') < 0 ? ' '.repeat(s.length) : s.replace(/[^\n]/g, ' ');
}

/** Lexes JS, TS, JSX and TSX. `jsx` stops `</tag>` being read as a regex. */
export function lexJs(src: string, jsx = false): LexedJs {
  const out: string[] = [];
  const comments: Spans = [];
  const literals: Spans = [];
  const frames: number[] = []; // open-brace depth inside each `${ ... }`
  const n = src.length;
  let from = 0; // first raw offset not yet copied to `out`
  let i = 0;
  const hide = (start: number, end: number, literal = true): void => {
    if (literal && end > start) literals.push(start, end);
    if (start > from) out.push(src.slice(from, start));
    out.push(blank(src.slice(start, end)));
    from = end;
  };
  const template = (): void => {
    // i is just past a backtick or a `}` closing an expression; scan template text.
    const start = i;
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92) { i += 2; continue; }
      if (c === 96) { hide(start, i); i++; return; }
      if (c === 36 && src.charCodeAt(i + 1) === 123) { hide(start, i); frames.push(0); i += 2; return; }
      i++;
    }
    hide(start, n);
    i = n;
  };
  const regexMayStart = (at: number): boolean => {
    let k = at - 1;
    while (k >= 0 && isSpace(src.charCodeAt(k))) k--;
    if (k < 0) return true;
    const c = src.charCodeAt(k);
    if (isIdent(c)) {
      let s = k;
      while (s > 0 && isIdent(src.charCodeAt(s - 1))) s--;
      return REGEX_KEYWORDS.has(src.slice(s, k + 1));
    }
    if (c === 41 || c === 93) return false; // ) ]
    if (jsx && c === 60) return false; // `</` closes a tag
    return REGEX_PREV.has(src[k] ?? '');
  };
  while (i < n) {
    SPECIAL.lastIndex = i;
    const m = SPECIAL.exec(src);
    if (!m) break;
    i = m.index;
    const c = src.charCodeAt(i);
    if (c === 47) { // '/'
      const d = src.charCodeAt(i + 1);
      if (d === 47) {
        let e = src.indexOf('\n', i);
        if (e < 0) e = n;
        comments.push(i, e);
        hide(i, e, false);
        i = e;
        continue;
      }
      if (d === 42) {
        let e = src.indexOf('*/', i + 2);
        e = e < 0 ? n : e + 2;
        comments.push(i, e);
        hide(i, e, false);
        i = e;
        continue;
      }
      if (regexMayStart(i)) {
        let j = i + 1;
        let inClass = false;
        while (j < n) {
          const r = src.charCodeAt(j);
          if (r === NL) break;
          if (r === 92) { j += 2; continue; }
          if (r === 91) inClass = true;
          else if (r === 93) inClass = false;
          else if (r === 47 && !inClass) break;
          j++;
        }
        if (j < n && src.charCodeAt(j) === 47) {
          hide(i + 1, j);
          i = j + 1;
          continue;
        }
      }
      i++;
      continue;
    }
    if (c === 39 || c === 34) { // ' "
      let j = i + 1;
      while (j < n) {
        const r = src.charCodeAt(j);
        if (r === 92) { j += 2; continue; }
        if (r === c || r === NL) break;
        j++;
      }
      if (j > n) j = n;
      hide(i + 1, j);
      i = j < n && src.charCodeAt(j) === c ? j + 1 : j;
      continue;
    }
    if (c === 96) { i++; template(); continue; }
    if (c === 123) { // {
      const top = frames.length - 1;
      if (top >= 0) frames[top] = (frames[top] ?? 0) + 1;
      i++;
      continue;
    }
    // '}'
    const top = frames.length - 1;
    if (top >= 0) {
      if (frames[top] === 0) { frames.pop(); i++; template(); continue; }
      frames[top] = (frames[top] ?? 1) - 1;
    }
    i++;
  }
  if (from < n) out.push(src.slice(from));
  return { code: out.join(''), comments, literals };
}

/** Lexes SQL: `--` and block comments, single-quoted literals ('' escape) and $tag$ bodies are hidden. */
export function lexSql(src: string, keepDollarBodies = true): Lexed {
  const out: string[] = [];
  const comments: Spans = [];
  const n = src.length;
  let from = 0;
  let i = 0;
  const hide = (start: number, end: number): void => {
    if (start > from) out.push(src.slice(from, start));
    out.push(blank(src.slice(start, end)));
    from = end;
  };
  const SQL_SPECIAL = /[-/'$]/g;
  while (i < n) {
    SQL_SPECIAL.lastIndex = i;
    const m = SQL_SPECIAL.exec(src);
    if (!m) break;
    i = m.index;
    const c = src[i];
    const d = src[i + 1];
    if (c === '-' && d === '-') {
      let e = src.indexOf('\n', i);
      if (e < 0) e = n;
      comments.push(i, e);
      hide(i, e);
      i = e;
    } else if (c === '/' && d === '*') {
      let e = src.indexOf('*/', i + 2);
      e = e < 0 ? n : e + 2;
      comments.push(i, e);
      hide(i, e);
      i = e;
    } else if (c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === "'" && src[j + 1] === "'") { j += 2; continue; }
        if (src[j] === "'") break;
        j++;
      }
      hide(i + 1, Math.min(j, n));
      i = j + 1;
    } else if (c === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(src.slice(i, i + 64));
      if (!tag) { i++; continue; }
      const close = src.indexOf(tag[0], i + tag[0].length);
      const end = close < 0 ? n : close + tag[0].length;
      if (!keepDollarBodies) hide(i + tag[0].length, close < 0 ? n : close);
      i = end;
    } else {
      i++;
    }
  }
  if (from < n) out.push(src.slice(from));
  return { code: out.join(''), comments };
}

/** Offsets where each line starts. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  let k = text.indexOf('\n');
  while (k >= 0) {
    starts.push(k + 1);
    k = text.indexOf('\n', k + 1);
  }
  return starts;
}

/** 1-based line of an offset, by binary search over `lineStarts`. */
export function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}
