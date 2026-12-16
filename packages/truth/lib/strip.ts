// Comment-stripping normaliser, shared by the equivalent-mutant filter (Meta ACH strips comments before judging)
// and flywheel's shipped-bytes hash D(c).
// normalizeSource(src, file) drops comments and every whitespace run that cannot change meaning, but keeps
// string, template and regex literals byte for byte. Two sources with the same normal form differ only in
// comments or layout. The filter is conservative: when in doubt it keeps text, so it can miss an equivalence
// but never calls a real change equivalent.
import { extname } from 'node:path';
import { lexJs } from '../../scan/index.ts';

const JS_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const HASH_EXT = new Set(['.py', '.sh', '.bash', '.rb', '.yml', '.yaml', '.toml']);
const ID = /[A-Za-z0-9_$\u0080-\uffff]/;

export type Segment = { readonly kind: 'code' | 'lit'; readonly text: string };
const at = (s: string, i: number): string => s[i] ?? '';

/** Splits JS/TS into code and literal segments with the one lexer (packages/scan); each comment becomes one space.
 * A shebang line is dropped. Literal bodies (strings, template text, regexes) are kept byte for byte. */
function jsSegments(source: string): Segment[] {
  const src = source.startsWith('#!') ? source.slice(source.indexOf('\n') < 0 ? source.length : source.indexOf('\n')) : source;
  const { comments, literals } = lexJs(src);
  const cuts: { start: number; end: number; kind: 'comment' | 'lit' }[] = [];
  for (let k = 0; k < comments.length; k += 2) cuts.push({ start: comments[k] ?? 0, end: comments[k + 1] ?? 0, kind: 'comment' });
  for (let k = 0; k < literals.length; k += 2) cuts.push({ start: literals[k] ?? 0, end: literals[k + 1] ?? 0, kind: 'lit' });
  const ordered = cuts.toSorted((a, b) => a.start - b.start);
  const segs: Segment[] = [];
  let code = '';
  let from = 0;
  for (const c of ordered) {
    code += src.slice(from, c.start);
    if (c.kind === 'comment') code += ' ';
    else {
      if (code) segs.push({ kind: 'code', text: code });
      segs.push({ kind: 'lit', text: src.slice(c.start, c.end) });
      code = '';
    }
    from = c.end;
  }
  code += src.slice(from);
  if (code) segs.push({ kind: 'code', text: code });
  return segs;
}

// Drops '#' comments outside simple quotes, line by line (shell, Python, YAML, TOML).
function hashSegments(src: string): Segment[] {
  const out = src.split('\n').map((line) => {
    let q = '';
    for (let i = 0; i < line.length; i++) {
      const c = at(line, i);
      if (q) { if (c === '\\') i++; else if (c === q) q = ''; continue; }
      if (c === '"' || c === "'") q = c;
      else if (c === '#' && (i === 0 || /\s/.test(at(line, i - 1))) && !(i === 0 && line.startsWith('#!'))) return line.slice(0, i);
    }
    return line;
  });
  return [{ kind: 'code', text: out.join('\n') }];
}

// Keeps a space only where removing it could join two tokens: two identifier chars, or `+ +`, `- -`, `/ /`.
function squeeze(text: string, before: string, after: string): string {
  return text.replace(/\s+/g, (m: string, off: number) => {
    const a = off > 0 ? at(text, off - 1) : before;
    const b = off + m.length < text.length ? at(text, off + m.length) : after;
    if (!a || !b) return '';
    if (ID.test(a) && ID.test(b)) return ' ';
    if (a === b && '+-/'.includes(a)) return ' ';
    return '';
  });
}

export function normalizeSource(src: string, file = ''): string {
  const ext = extname(file).toLowerCase();
  const segs = JS_EXT.has(ext) ? jsSegments(src) : HASH_EXT.has(ext) ? hashSegments(src) : [{ kind: 'code' as const, text: src }];
  return segs.map((s, k) => {
    if (s.kind === 'lit') return s.text;
    const before = segs[k - 1]?.text.at(-1) ?? '';
    const after = segs[k + 1]?.text[0] ?? '';
    return squeeze(s.text, before, after);
  }).join('');
}
