// Reads JavaScript and TypeScript text far enough to answer: which function, block and loop is this call in?
// The lexer blanks strings and comments and keeps every offset, so brackets can be matched on `code` alone.
import { blank, lexJs, lineAt, lineStarts } from '../scan/scan.api.ts';

export interface Range {
  readonly start: number;
  readonly end: number;
}
export interface Call extends Range {
  readonly name: string;
  readonly open: number;
}
export interface Guard extends Range {
  readonly condition: Range;
  readonly met: Range;
  readonly otherwise: Range | null;
}
export interface Source {
  /** Strings and comments blanked. */
  readonly code: string;
  /** Only comments blanked. */
  readonly text: string;
  readonly literals: readonly Range[];
  readonly functions: readonly Range[];
  readonly blocks: readonly Range[];
  readonly loops: readonly Range[];
  readonly guards: readonly Guard[];
  readonly line: (offset: number) => number;
}

const CONTROL = /(?<![\w$.])(?:if|for|for\s+await|while|switch|catch|with)$/;
const RETURN_TYPE = /\)\s*:\s*[\w$][\w$<>[\]|&.,\s]*$/;
const NEXT_STATEMENT = /^(?:const|let|var|function|async|return|if|for|while|switch|try|throw|export|import|await|class|type|interface)\b/;
export const isWord = (c: string | undefined): boolean => c !== undefined && /[\w$]/.test(c);
export const inside = (r: Range, offset: number): boolean => offset >= r.start && offset < r.end;

const pairsOf = (spans: readonly number[]): Range[] => {
  const out: Range[] = [];
  for (let i = 0; i + 1 < spans.length; i += 2) out.push({ start: spans[i] ?? 0, end: spans[i + 1] ?? 0 });
  return out;
};

/** The offset just past the bracket that closes the one at `open`, or the end of the text. */
function closeOf(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && --depth === 0) return i + 1;
  }
  return code.length;
}

/** The end of the expression or simple statement at `from`: its closing bracket, `;`, `,` or the next statement's line. */
function statementEnd(code: string, from: number, comma: boolean): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth-- === 0) return i;
    } else if (depth === 0 && (c === ';' || (comma && c === ','))) return i + 1;
    else if (depth === 0 && c === '\n' && NEXT_STATEMENT.test(code.slice(i, i + 200).trimStart())) return i;
  }
  return code.length;
}

const skipSpace = (code: string, from: number): number => {
  let i = from;
  while (i < code.length && /\s/.test(code[i] ?? '')) i++;
  return i;
};

/** A block, or the one statement that stands where a block could. */
function body(code: string, from: number): Range {
  const start = skipSpace(code, from);
  if (code[start] === '{') return { start, end: closeOf(code, start) };
  const nested = /^(?:if|for|while)(?:\s+await)?\s*\(/.exec(code.slice(start, start + 40));
  if (nested === null) return { start, end: statementEnd(code, start, false) };
  const met = body(code, closeOf(code, start + nested[0].length - 1));
  return { start, end: (elseOf(code, met) ?? met).end };
}

/** The `else` branch that follows the block `met`, or null. */
function elseOf(code: string, met: Range): Range | null {
  const next = /^\s*;?\s*else\b/.exec(code.slice(met.end, met.end + 200));
  return next === null ? null : body(code, met.end + next[0].length);
}

function openOf(code: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const c = code[i];
    if (c === ')') depth++;
    else if (c === '(' && --depth === 0) return i;
  }
  return -1;
}

/** True when the `{` at `open` starts a function body, not an object, a class or a control block. */
function opensFunction(code: string, open: number): boolean {
  const window = code.slice(Math.max(0, open - 400), open),
    before = window.trimEnd();
  if (before.endsWith('=>')) return true;
  const typed = RETURN_TYPE.exec(before);
  if (!before.endsWith(')') && typed === null) return false;
  const paren = openOf(code, open - (window.length - before.length) - (typed === null ? 1 : typed[0].length));
  return paren >= 0 && !CONTROL.test(code.slice(Math.max(0, paren - 40), paren).trimEnd());
}

export function readSource(path: string, raw: string): Source {
  const lexed = lexJs(raw, /\.[jt]sx$/.test(path));
  const { code } = lexed;
  let text = raw;
  for (const c of pairsOf(lexed.comments)) text = text.slice(0, c.start) + blank(text.slice(c.start, c.end)) + text.slice(c.end);
  const functions: Range[] = [],
    blocks: Range[] = [],
    loops: Range[] = [],
    guards: Guard[] = [],
    stack: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') stack.push(i);
    else if (code[i] === '}') {
      const start = stack.pop();
      if (start === undefined) continue;
      blocks.push({ start, end: i + 1 });
      if (opensFunction(code, start)) functions.push({ start, end: i + 1 });
    }
  }
  for (const m of code.matchAll(/=>\s*(?![\s{])/g))
    functions.push({ start: m.index + 2, end: statementEnd(code, m.index + m[0].length, true) });
  for (const m of code.matchAll(/(?<![\w$.])(if|for|while)(?:\s+await)?\s*\(/g)) {
    const open = m.index + m[0].length - 1,
      condition = { start: open, end: closeOf(code, open) },
      met = body(code, condition.end);
    if (m[1] !== 'if') {
      loops.push(met);
      continue;
    }
    const otherwise = elseOf(code, met);
    guards.push({ start: m.index, end: (otherwise ?? met).end, condition, met, otherwise });
  }
  for (const m of code.matchAll(/(?<![\w$.])do\s*\{/g)) loops.push({ start: m.index, end: closeOf(code, m.index + m[0].length - 1) });
  // A callback of .map/.forEach and the like runs once per item too.
  for (const m of code.matchAll(/\.\s*(?:map|forEach|flatMap|filter|reduce)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    loops.push({ start: open, end: closeOf(code, open) });
  }
  const starts = lineStarts(raw);
  return { code, text, literals: pairsOf(lexed.literals), functions, blocks, loops, guards, line: (offset) => lineAt(starts, offset) };
}

/** The smallest range holding `offset`, or null at module level. */
export function innermost(ranges: readonly Range[], offset: number): Range | null {
  let best: Range | null = null;
  for (const r of ranges) if (inside(r, offset) && (best === null || r.end - r.start < best.end - best.start)) best = r;
  return best;
}

/** Every call of `name`. A bare name also matches a method of that name; a dotted name must match in full. */
export function callsOf(source: Source, name: string): Call[] {
  const { code } = source,
    out: Call[] = [];
  for (let at = code.indexOf(name); at !== -1; at = code.indexOf(name, at + name.length)) {
    if (isWord(code[at - 1]) || isWord(code[at + name.length])) continue;
    const open = skipSpace(code, at + name.length);
    if (code[open] !== '(' || /(?<![\w$.])function\s*\*?\s*$/.test(code.slice(Math.max(0, at - 40), at))) continue;
    const end = closeOf(code, open),
      after = code.slice(end, end + 200).trimStart();
    const statement = code.slice(Math.max(code.lastIndexOf(';', at), code.lastIndexOf('{', at), code.lastIndexOf('}', at)) + 1, at);
    // `name(x) {` and `name(x): T` declare a method; `ok ? name(x) : y` calls it.
    if (after.startsWith('{') || (after.startsWith(':') && !/\?(?![.?:])/.test(statement))) continue;
    out.push({ name, start: at, open, end });
  }
  return out;
}

/** True when `text` holds `word` with no identifier character on either side. */
export function mentions(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!isWord(text[at - 1]) && !isWord(text[at + word.length])) return true;
  }
  return false;
}
