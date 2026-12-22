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
const SPECIAL = /[/'"`{}]/g, SPECIAL_JSX = /[/'"`{}<]/g, TEXT_END = /[<{]/g;
const NL = 10;
const CONTROL_HEAD = /(?:^|[^.\w$])(?:if|while|for|for\s+await|with)\s*$/;
const TAG = /<[A-Za-z_$>]/y;
// `<T,>`, `<T = X>`, `<T extends X>` and `<const T` open type parameters; `<T>(` does too unless `</T` follows somewhere.
const TYPE_PARAMS = /<(?:const\s|[\w$]+\s*(?:[,=]|extends\s))/y, CALLED = /<([\w$]+)>\s*\(/y;
type Mode = 'code' | 'text' | 'tag';

const isIdent = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;
const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/** Spaces for every character of `s` except newlines. */
export function blank(s: string): string {
  return s.indexOf('\n') < 0 ? ' '.repeat(s.length) : s.replace(/[^\n]/g, ' ');
}

/** Lexes JS, TS, JSX and TSX. With `jsx`, the text between tags is hidden like a string's, so an apostrophe or a backtick in
 *  a sentence opens no string. Where the tags do not close, a `<` was no tag, or the file is broken: it is read again without. */
export function lexJs(src: string, jsx = false): LexedJs {
  const read = scan(src, jsx, jsx);
  return read.closed ? read : scan(src, jsx, false);
}

function scan(src: string, jsx: boolean, tags: boolean): LexedJs & { readonly closed: boolean } {
  const out: string[] = [];
  const comments: Spans = [];
  const literals: Spans = [];
  const frames: number[] = []; // open-brace depth inside each `${ ... }` and each `{ ... }` of a tag or its text
  const resume: Mode[] = []; // what each of those goes back to: 'code' for a template's
  const trees: number[] = []; // elements open in each tag tree, the innermost tree last
  const special = tags ? SPECIAL_JSX : SPECIAL;
  let mode: Mode = 'code';
  const n = src.length;
  let from = 0; // first raw offset not yet copied to `out`
  let i = 0;
  const hide = (start: number, end: number, literal = true): void => {
    if (literal && end > start) literals.push(start, end);
    if (start > from) out.push(src.slice(from, start));
    out.push(blank(src.slice(start, end)));
    from = end;
  };
  const open = (back: Mode): void => { frames.push(0); resume.push(back); mode = 'code'; };
  /** Where `what` next stands, or the end of the text. */
  const find = (what: string, at: number): number => { const k = src.indexOf(what, at); return k === -1 ? n : k; };
  /** Hides the comment that starts at i, if one does, and moves past it. */
  const comment = (): boolean => {
    const d = src.charCodeAt(i + 1);
    if (src.charCodeAt(i) !== 47 || (d !== 47 && d !== 42)) return false;
    const e = d === 47 ? find('\n', i) : Math.min(n, find('*/', i + 2) + 2);
    comments.push(i, e);
    hide(i, e, false);
    i = e;
    return true;
  };
  const template = (): void => {
    // i is just past a backtick or a `}` closing an expression; scan template text.
    const start = i;
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92) { i += 2; continue; }
      if (c === 96) { hide(start, i); i++; return; }
      if (c === 36 && src.charCodeAt(i + 1) === 123) { hide(start, i); open('code'); i += 2; return; }
      i++;
    }
    hide(start, n);
    i = n;
  };
  /** The start of the hidden span that covers `at`, or -1. `spans` end before the text being read. */
  const cover = (spans: Spans, at: number): number => {
    let k = spans.length - 2;
    while (k >= 0 && (spans[k] ?? 0) > at) k -= 2;
    return k >= 0 && at < (spans[k + 1] ?? 0) ? spans[k] ?? 0 : -1;
  };
  /** Whether the `)` at `close` ends the head of an if, while or for, after which a statement starts. */
  const endsHead = (close: number): boolean => {
    let depth = 0;
    for (let k = close; k >= 0; k--) {
      const c = src.charCodeAt(k);
      if (c !== 40 && c !== 41) continue;
      const hidden = Math.max(cover(comments, k), cover(literals, k));
      if (hidden >= 0) k = hidden;
      else if (c === 41) depth++;
      else if (--depth === 0) return CONTROL_HEAD.test(src.slice(Math.max(0, k - 16), k));
    }
    return false;
  };
  /** Whether an expression may start at `at`: a `/` there opens a regex and a `<` opens a tag, not a division or a comparison. */
  const expressionAt = (at: number): boolean => {
    const blankFrom = (k: number): number => (isSpace(src.charCodeAt(k)) ? k : cover(comments, k));
    let k = at - 1;
    for (let gap = blankFrom(k); gap >= 0; gap = blankFrom(k)) k = gap - 1;
    if (k < 0) return true;
    const c = src.charCodeAt(k), p = src.charCodeAt(k - 1);
    if (isIdent(c)) {
      let s = k;
      while (s > 0 && isIdent(src.charCodeAt(s - 1))) s--;
      return src[s - 1] !== '.' && REGEX_KEYWORDS.has(src.slice(s, k + 1));
    }
    if (c === 41) return endsHead(k);
    if ((c === 43 || c === 45) && p === c) return expressionAt(k - 1); // `x++ /` divides, `++/` cannot
    if (c === 33 && !isSpace(p)) return expressionAt(k); // `x! /` divides, `!/re/` negates
    if (jsx && c === 60) return false; // `</` closes a tag
    return REGEX_PREV.has(src[k] ?? '');
  };
  const opensTag = (at: number): boolean => {
    TAG.lastIndex = TYPE_PARAMS.lastIndex = CALLED.lastIndex = at;
    if (!TAG.test(src) || TYPE_PARAMS.test(src) || !expressionAt(at)) return false;
    const name = CALLED.exec(src)?.[1];
    return name === undefined || src.includes(`</${name}`, at);
  };
  /** An element opened (1), closed (-1) or closed itself (0): on to the text around it, or out of the tree. */
  const element = (change: number): void => {
    const left = (trees.pop() ?? 0) + change;
    if (left > 0) trees.push(left);
    mode = left > 0 ? 'text' : 'code';
  };
  const text = (): void => {
    const start = i;
    TEXT_END.lastIndex = i;
    i = TEXT_END.exec(src)?.index ?? n;
    hide(start, i);
    if (src.charCodeAt(i) === 123) { i++; open('text'); return; }
    if (src.charCodeAt(i + 1) !== 47) { i++; mode = 'tag'; return; }
    i = find('>', i) + 1;
    if (i <= n) element(-1);
  };
  /** Inside `<name ...`: a quoted value has no escapes and may span lines; `<` opens type arguments. */
  const tag = (): void => {
    let types = 0;
    while (i < n) {
      if (comment()) continue;
      const c = src.charCodeAt(i++);
      if (c === 34 || c === 39) {
        const end = find(src[i - 1] ?? '', i);
        hide(i, end);
        i = end + 1;
      } else if (c === 60) types++;
      else if (c === 123 && types === 0) { open('tag'); return; }
      else if (c === 62 && types > 0) types -= src.charCodeAt(i - 2) === 61 ? 0 : 1; // `=>` closes no type argument
      else if (c === 62) { element(src.charCodeAt(i - 2) === 47 ? 0 : 1); return; }
    }
  };
  while (i < n) {
    if (mode !== 'code') { if (mode === 'text') text(); else tag(); continue; }
    special.lastIndex = i;
    const m = special.exec(src);
    if (!m) break;
    i = m.index;
    const c = src.charCodeAt(i);
    if (c === 47) { // '/'
      if (comment()) continue;
      if (expressionAt(i)) {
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
    if (c === 60) { // <
      if (opensTag(i)) { trees.push(0); mode = 'tag'; }
      i++;
      continue;
    }
    if (c === 123) { // {
      const top = frames.length - 1;
      if (top >= 0) frames[top] = (frames[top] ?? 0) + 1;
      i++;
      continue;
    }
    // '}'
    const top = frames.length - 1;
    if (top >= 0) {
      if (frames[top] === 0) {
        frames.pop(); i++;
        mode = resume.pop() ?? 'code';
        if (mode === 'code') template();
        continue;
      }
      frames[top] = (frames[top] ?? 1) - 1;
    }
    i++;
  }
  if (from < n) out.push(src.slice(from));
  return { code: out.join(''), comments, literals, closed: trees.length === 0 };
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
