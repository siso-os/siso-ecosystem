// The docs view of a source file, built on the one lexer (packages/scan). Output has the SAME length and newlines as
// the input, so offsets in `code` map 1:1 to lines in the original. Comments, template text and regex bodies become
// spaces; plain string literals are kept (import specifiers and route paths live in them). `loc` counts lines with
// anything but a comment on them.
import { lexJs } from '../../../scan/index.ts';
import { lineAt, lineStarts } from '../../../scan/scan.api.ts';

const isQuote = (c: string | undefined): boolean => c === '"' || c === "'";

export function strip(src: string): { code: string; loc: number } {
  const { code, comments, literals } = lexJs(src);
  const parts: string[] = [];
  let from = 0;
  for (let k = 0; k < literals.length; k += 2) {
    const start = literals[k] ?? 0;
    const end = literals[k + 1] ?? start;
    if (!isQuote(src[start - 1])) continue;
    parts.push(code.slice(from, start), src.slice(start, end));
    from = end;
  }
  parts.push(code.slice(from));
  const commentless = src.split('');
  for (let k = 0; k < comments.length; k += 2) {
    for (let i = comments[k] ?? 0; i < (comments[k + 1] ?? 0); i++) if (commentless[i] !== '\n') commentless[i] = ' ';
  }
  const loc = commentless.join('').split('\n').filter((l) => l.trim() !== '').length;
  return { code: parts.join(''), loc };
}

/** offset -> 1-based line, by binary search over line starts (no per-finding rescan from byte 0). */
export function lineIndex(src: string): (offset: number) => number {
  const starts = lineStarts(src);
  return (offset) => lineAt(starts, offset);
}

/** Offsets inside a plain string literal of already-stripped code (quotes excluded). Used to skip `"app.get('/x')"`. */
export function stringMask(code: string): Uint8Array {
  const mask = new Uint8Array(code.length);
  const { literals } = lexJs(code);
  for (let k = 0; k < literals.length; k += 2) {
    const start = literals[k] ?? 0;
    if (isQuote(code[start - 1])) mask.fill(1, start, literals[k + 1] ?? start);
  }
  return mask;
}
