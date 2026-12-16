// The zero-AI mechanical autofix engine's pure core (MIT): source text in, byte-exact edits out. No I/O, no clock.
// Each rule rewrites only the shapes whose rewrite is provably behaviour-preserving and flags the rest for a human:
//   v3-mutating-array-sort   `.sort()`/`.reverse()` on a fresh dense array literal whose result is used, or on a
//                            primitive-literal local that is returned at once and named nowhere else -> toSorted/toReversed
//   v3-symlink-main-guard    a top-level main guard that compares argv[1] unresolved -> realpathSync(...) (+ the import)
//   ban-console-log-in-prod  a lone top-level console.log('ready'|'done'|'started'|'stopped') -> one JSON stdout line;
//                            any other console.log in production code is flagged, never rewritten (a redaction decision)
// A small lexer blanks comments, strings, template text and regex bodies first, so a lookalike inside a string or a
// comment is never touched. Offsets index the original source (UTF-16 code units, the unit String#slice uses).
export type RuleId = 'v3-mutating-array-sort' | 'v3-symlink-main-guard' | 'ban-console-log-in-prod';
export const RULE_IDS: readonly RuleId[] = ['v3-mutating-array-sort', 'v3-symlink-main-guard', 'ban-console-log-in-prod'];

export interface Edit { readonly rule: RuleId; readonly start: number; readonly end: number; readonly replacement: string }
export interface Flag { readonly rule: RuleId; readonly line: number; readonly why: string }
export interface Plan { readonly edits: readonly Edit[]; readonly flags: readonly Flag[] }

const REGEX_AFTER = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await']);
const WORD = /[\w$]/;
const SPACE = /\s/;

/** A same-length view of `src`: comment, string, template-text and regex bodies blanked; newlines and delimiters kept. */
export function mask(src: string): string {
  const out = src.split('');
  const n = src.length;
  const blank = (from: number, to: number): void => {
    for (let k = from; k < Math.min(to, n); k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const holes: number[] = []; // brace depth at each open `${`
  let depth = 0;
  let prev = '';
  let i = 0;
  while (i < n) {
    const c = src.charAt(i);
    const d = src.charAt(i + 1);
    if (c === '/' && d === '/') {
      const e = src.indexOf('\n', i);
      const end = e < 0 ? n : e;
      blank(i, end);
      i = end;
    } else if (c === '/' && d === '*') {
      const e = src.indexOf('*/', i + 2);
      const end = e < 0 ? n : e + 2;
      blank(i, end);
      i = end;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && src.charAt(j) !== c && src.charAt(j) !== '\n') j += src.charAt(j) === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      prev = 'x';
    } else if (c === '`' || (c === '}' && holes.length > 0 && holes.at(-1) === depth)) {
      if (c === '}') holes.pop();
      let j = i + 1;
      while (j < n && src.charAt(j) !== '`' && !(src.charAt(j) === '$' && src.charAt(j + 1) === '{')) j += src.charAt(j) === '\\' ? 2 : 1;
      blank(i + 1, j);
      if (j < n && src.charAt(j) === '$') {
        holes.push(depth);
        i = j + 2;
        prev = '(';
      } else {
        i = j + 1;
        prev = 'x';
      }
    } else if (c === '/' && REGEX_AFTER.has(prev)) {
      let j = i + 1;
      let inClass = false;
      while (j < n && src.charAt(j) !== '\n' && (inClass || src.charAt(j) !== '/')) {
        if (src.charAt(j) === '\\') j += 1;
        else if (src.charAt(j) === '[') inClass = true;
        else if (src.charAt(j) === ']') inClass = false;
        j += 1;
      }
      blank(i + 1, j);
      i = j + 1;
      prev = 'x';
    } else if (WORD.test(c)) {
      let j = i + 1;
      while (j < n && WORD.test(src.charAt(j))) j += 1;
      prev = REGEX_WORDS.has(src.slice(i, j)) ? '' : 'x';
      i = j;
    } else {
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      if (!SPACE.test(c)) prev = c;
      i += 1;
    }
  }
  return out.join('');
}

const OPEN: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };
const CLOSE: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/** The index of the bracket matching the one at `at` (forward from an opener, backward from a closer), or -1. */
export function matchBracket(m: string, at: number): number {
  const c = m.charAt(at);
  const forward = CLOSE[c] !== undefined;
  const stack: string[] = [];
  for (let i = at; forward ? i < m.length : i >= 0; i += forward ? 1 : -1) {
    const x = m.charAt(i);
    if (forward ? CLOSE[x] !== undefined : OPEN[x] !== undefined) stack.push(x);
    else if (forward ? OPEN[x] !== undefined : CLOSE[x] !== undefined) {
      const top = stack.pop();
      if (top === undefined || (forward ? CLOSE[top] !== x : OPEN[top] !== x)) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

const skipBack = (m: string, i: number): number => {
  let k = i;
  while (k >= 0 && SPACE.test(m.charAt(k))) k -= 1;
  return k;
};
const skipFwd = (m: string, i: number): number => {
  let k = i;
  while (k < m.length && SPACE.test(m.charAt(k))) k += 1;
  return k;
};
const lineAt = (src: string, at: number): number => src.slice(0, at).split('\n').length;

/** What precedes position `at`: 'statement' (BOF, `;`, `{`, a statement keyword), 'expression' (an operator or an
 *  expression keyword: a `[` here opens an array literal), or 'member' (a value: a `[` here indexes it). */
function context(m: string, at: number): 'statement' | 'expression' | 'member' {
  const k = skipBack(m, at);
  if (k < 0) return 'statement';
  const c = m.charAt(k);
  if (c === ';' || c === '{') return 'statement';
  if (WORD.test(c)) {
    let s = k;
    while (s > 0 && WORD.test(m.charAt(s - 1))) s -= 1;
    const word = m.slice(s, k + 1);
    if (word === 'else' || word === 'do') return 'statement';
    return REGEX_WORDS.has(word) ? 'expression' : 'member';
  }
  if ((c === '+' || c === '-') && m.charAt(k - 1) === c) return 'member';
  return '=(,:[?!&|*%<>~^+-'.includes(c) ? 'expression' : 'member';
}

/** Splits an array literal's inner text at its top-level commas; null when it has a hole (`[,1]`, `[1,,2]`). */
function elements(m: string, from: number, to: number): { start: number; end: number }[] | null {
  const out: { start: number; end: number }[] = [];
  let start = from;
  let depth = 0;
  for (let i = from; i <= to; i++) {
    const c = i === to ? ',' : m.charAt(i);
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ',' && depth === 0) {
      if (m.slice(start, i).trim() === '') {
        if (i === to && out.length > 0) return out; // a trailing comma
        if (i === to && start === from) return out; // []
        return null;
      }
      out.push({ start, end: i });
      start = i + 1;
    }
  }
  return out;
}

const LITERAL = /^\s*(?:-?\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|true|false|null)\s*$/i;

function arraySort(src: string, m: string): Edit[] {
  const edits: Edit[] = [];
  for (const hit of m.matchAll(/\.\s*(sort|reverse)\s*\(/g)) {
    const name = hit[1] ?? '';
    const dot = hit.index;
    const open = dot + hit[0].length - 1;
    const close = matchBracket(m, open);
    if (close < 0 || (name === 'reverse' && m.slice(open + 1, close).trim() !== '')) continue;
    const recvEnd = skipBack(m, dot - 1);
    if (m.charAt(recvEnd) !== ']') continue;
    const recvStart = matchBracket(m, recvEnd);
    if (recvStart < 0) continue;
    const where = context(m, recvStart - 1);
    if (where === 'member') continue;
    const next = m.charAt(skipFwd(m, close + 1));
    if (where === 'statement' && !'.[('.includes(next || ';')) continue; // a discarded result: an expression statement
    if (elements(m, recvStart + 1, recvEnd) === null) continue;
    const at = dot + hit[0].indexOf(name);
    edits.push({ rule: 'v3-mutating-array-sort', start: at, end: at + name.length, replacement: name === 'sort' ? 'toSorted' : 'toReversed' });
  }
  const local = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]*)?=\s*\[([^[\]]*)\]\s*;\s*return\s+([A-Za-z_$][\w$]*)\s*\.\s*(sort|reverse)\s*\(\s*\)/g;
  for (const hit of m.matchAll(local)) {
    const [whole, id = '', inner = '', ret = '', name = ''] = hit;
    if (id !== ret || src.includes('eval(')) continue;
    if ((m.match(new RegExp(`(?<![\\w$.])${id.replace(/\$/g, '\\$')}(?![\\w$])`, 'g')) ?? []).length !== 2) continue;
    const innerAt = hit.index + whole.indexOf('[') + 1;
    const els = elements(m, innerAt, innerAt + inner.length);
    if (els === null || els.length === 0 || !els.every((e) => LITERAL.test(src.slice(e.start, e.end)))) continue;
    const at = hit.index + whole.lastIndexOf(name);
    edits.push({ rule: 'v3-mutating-array-sort', start: at, end: at + name.length, replacement: name === 'sort' ? 'toSorted' : 'toReversed' });
  }
  return edits;
}

interface NamedImport { readonly names: readonly string[]; readonly close: number }
/** The single-line value imports `import { a, b } from 'mod'` of a module (type-only imports excluded). */
function importsOf(src: string, mod: string): NamedImport[] {
  const rx = new RegExp(`^import\\s*\\{([^}\\n]*)\\}\\s*from\\s*['"]${mod.replace(/[.:]/g, '\\$&')}['"]`, 'gm');
  return [...src.matchAll(rx)].map((h) => ({
    names: (h[1] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '' && !s.startsWith('type ') && !s.includes(' as ')),
    close: h.index + h[0].indexOf('}'),
  }));
}
const imported = (src: string, name: string, mod: string): boolean => importsOf(src, mod).some((i) => i.names.includes(name));

const GUARDS: readonly { readonly rx: RegExp; readonly needs: readonly (readonly [string, string])[]; readonly inner: string }[] = [
  { rx: /resolve\(process\.argv\[1\]\) === fileURLToPath\(import\.meta\.url\)/, inner: 'resolve(process.argv[1])',
    needs: [['resolve', 'node:path'], ['fileURLToPath', 'node:url']] },
  { rx: /import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href/, inner: 'process.argv[1]', needs: [['pathToFileURL', 'node:url']] },
];

function mainGuard(src: string, m: string): Edit[] {
  if (/\brealpathSync\b/.test(m) && !imported(src, 'realpathSync', 'node:fs')) return []; // a local realpathSync: never shadow it
  const edits: Edit[] = [];
  let offset = 0;
  for (const line of m.split('\n')) {
    const top = /^if \((?:process\.argv\[1\] && )?/.exec(line);
    const g = top ? GUARDS.find((x) => x.rx.test(line.slice(top[0].length)) && x.rx.exec(line)?.index === top[0].length) : undefined;
    if (top && g && g.needs.every(([name, mod]) => imported(src, name, mod))) {
      const at = offset + top[0].length + line.slice(top[0].length).indexOf(g.inner);
      edits.push({ rule: 'v3-symlink-main-guard', start: at, end: at + g.inner.length, replacement: `realpathSync(${g.inner})` });
    }
    offset += line.length + 1;
  }
  if (edits.length === 0 || imported(src, 'realpathSync', 'node:fs')) return edits;
  const fs = importsOf(src, 'node:fs')[0];
  if (fs) {
    const k = skipBack(src, fs.close - 1);
    edits.push({ rule: 'v3-symlink-main-guard', start: k + 1, end: k + 1, replacement: src.charAt(k) === ',' ? ' realpathSync' : ', realpathSync' });
  } else {
    const first = /^import\b/m.exec(m);
    if (!first) return [];
    edits.push({ rule: 'v3-symlink-main-guard', start: first.index, end: first.index, replacement: "import { realpathSync } from 'node:fs';\n" });
  }
  return edits;
}

/** Paths where console output is the product (CLIs, tests, scripts): the ban-console-log rule's own ignores. */
const CONSOLE_OK = /(?:^|\/)(?:bin|cli|test|test-support|evals|scripts|fixtures)\/|(?:\.test|\.spec)\.[cm]?tsx?$|(?:^|\/)cli\.ts$/;
const STATUS = /^(?:ready|done|started|stopped)$/i;

function consoleLog(file: string, src: string, m: string): Plan {
  if (CONSOLE_OK.test(file)) return { edits: [], flags: [] };
  const edits: Edit[] = [];
  const flags: Flag[] = [];
  const hits = [...m.matchAll(/\bconsole\s*\.\s*log\s*\(/g)];
  for (const hit of hits) {
    const open = hit.index + hit[0].length - 1;
    const close = matchBracket(m, open);
    const arg = close < 0 ? '' : src.slice(open + 1, close).trim();
    const literal = /^(['"])([A-Za-z]+)\1$/.exec(arg);
    const end = skipFwd(m, close + 1);
    const lone = (m.match(/\bconsole\b/g) ?? []).length === 1 && !/\bprocess\b/.test(m);
    const topLevel = hit.index === 0 || m.charAt(hit.index - 1) === '\n';
    if (literal && STATUS.test(literal[2] ?? '') && lone && topLevel && (m.charAt(end) === ';' || m.charAt(end) === '\n' || end >= m.length)) {
      const line = `${JSON.stringify({ message: literal[2] })}\n`;
      edits.push({ rule: 'ban-console-log-in-prod', start: hit.index, end: close + 1, replacement: `process.stdout.write(${JSON.stringify(line)})` });
    } else flags.push({ rule: 'ban-console-log-in-prod', line: lineAt(src, hit.index), why: 'console.log in production code: route it through the logger' });
  }
  return { edits, flags };
}

/** Every edit (sorted by offset, overlaps dropped) and every review-only flag the enabled rules find in one file. */
export function planFixes(file: string, src: string, rules: ReadonlySet<RuleId> = new Set(RULE_IDS)): Plan {
  const m = mask(src);
  const edits: Edit[] = [];
  const flags: Flag[] = [];
  if (rules.has('v3-mutating-array-sort') && !file.split('/').includes('fixtures')) edits.push(...arraySort(src, m));
  if (rules.has('v3-symlink-main-guard')) edits.push(...mainGuard(src, m));
  if (rules.has('ban-console-log-in-prod')) {
    const p = consoleLog(file, src, m);
    edits.push(...p.edits);
    flags.push(...p.flags);
  }
  const kept: Edit[] = [];
  for (const e of edits.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
    const last = kept.at(-1);
    if (!last || e.start >= last.end || (e.start === e.end && e.start === last.start)) kept.push(e);
  }
  return { edits: kept, flags };
}

/** The source with every edit applied (edits are offsets into the original). */
export function applyEdits(src: string, edits: readonly Edit[]): string {
  let out = src;
  for (const e of edits.toSorted((a, b) => b.start - a.start || b.end - a.end)) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return out;
}
