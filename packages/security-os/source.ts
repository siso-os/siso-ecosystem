// SPDX-License-Identifier: MIT
// What every check reads: a repo's files, each lexed once, and a few helpers to follow a name to the code behind it.
// Lexing is Bedrock's own (packages/scan), so a word in a comment or a string is never mistaken for code.
import { readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { blank, lexJs, lineAt, lineStarts, walk } from '../scan/scan.api.ts';

export type CheckId =
  'unguarded-routes' | 'webhook-sig' | 'security-headers' | 'prompt-taint-fence' | 'sbom-sca' | 'pii-erasure-wall' | 'secret-hygiene';

export interface Finding {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly fix: string;
}

/** `seen` is how many things the check looked at. Zero findings on zero things is no proof, and the scorecard says so. */
export interface CheckResult {
  readonly check: CheckId;
  readonly seen: number;
  readonly findings: readonly Finding[];
}

export interface Source {
  readonly path: string;
  readonly text: string;
  /** Comments and the insides of strings are spaces here. Offsets are those of `text`. */
  readonly code: string;
  /** Only comments are spaces here. */
  readonly said: string;
  readonly lineOf: (at: number) => number;
}
export interface Range {
  readonly from: number;
  readonly to: number;
}

export interface Repo {
  readonly files: readonly string[];
  readonly text: (path: string) => string;
  /** Programs that ship: no tests, fixtures, type files or bundles. Only those whose text matches `about` are lexed. */
  readonly sources: (about: RegExp) => readonly Source[];
  readonly source: (path: string) => Source | null;
  /** The file in this repo that `spec` names when `from` imports it. */
  readonly resolve: (from: string, spec: string) => string | null;
}

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const NOT_SHIPPED = new RegExp(
  String.raw`(?:^|\/)(?:tests?|e2e|__tests__|__mocks__|mocks?|fakes?|stubs?|doubles?|fixtures?|vendor|dist|build|coverage|node_modules|\.next)\/` +
    String.raw`|\.(?:test|spec|stories|fixture|bench|test-\w+)\.[^/]+$|(?:^|\/)(?:fake|mock|stub)-[^/]+$|\.min\.js$|\.d\.[cm]?ts$`,
);
/** A line this long was written by a bundler. */
const LONGEST_LINE = 5_000;
function isBundled(text: string): boolean {
  for (let from = 0; from + LONGEST_LINE < text.length;) {
    // a regular expression took most of a second for this
    const end = text.lastIndexOf('\n', from + LONGEST_LINE);
    if (end < from) return true;
    from = end + 1;
  }
  return false;
}
/** Nobody writes a file this big by hand. */
const MAX_BYTES = 1_000_000;

export const isShipped = (path: string): boolean => !NOT_SHIPPED.test(path);

function lexed(path: string, text: string): Source {
  const { code, comments } = lexJs(text, path.endsWith('x'));
  let said = '',
    from = 0,
    starts: ReturnType<typeof lineStarts> | null = null;
  for (let i = 0; i + 1 < comments.length; i += 2) {
    const start = comments[i] ?? 0,
      end = comments[i + 1] ?? 0;
    said += text.slice(from, start) + blank(text.slice(start, end));
    from = end;
  }
  return { path, text, code, said: said + text.slice(from), lineOf: (at) => lineAt((starts ??= lineStarts(text)), at) };
}

function repo(files: readonly string[], read: (path: string) => string): Repo {
  const known = new Set(files),
    texts = new Map<string, string>(),
    sources = new Map<string, Source | null>();
  const text = (path: string): string => {
    const have = texts.get(path) ?? (known.has(path) ? read(path) : '');
    texts.set(path, have);
    return have;
  };
  const source = (path: string): Source | null => {
    const have = sources.get(path);
    if (have !== undefined) return have;
    const made = known.has(path) && CODE.test(path) && !isBundled(text(path)) ? lexed(path, text(path)) : null;
    sources.set(path, made);
    return made;
  };
  const shipped = files.filter((f) => CODE.test(f) && isShipped(f));
  return {
    files,
    text,
    source,
    sources: (about) =>
      shipped.flatMap((f) => {
        const one = about.test(text(f)) ? source(f) : null;
        return one ? [one] : [];
      }),
    resolve: (from, spec) => {
      const base = spec.startsWith('.') ? posix.join(posix.dirname(from), spec) : /^[@~]\//.test(spec) ? aliased(from, spec.slice(2), known) : null;
      return base === null ? null : (candidates(base).find((c) => known.has(c)) ?? null);
    },
  };
}

function candidates(base: string): readonly string[] {
  const bare = base.replace(/\.[cm]?jsx?$/, ''),
    ends = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '/index.ts', '/index.tsx', '/index.js'];
  return [base, ...ends.map((end) => bare + end)];
}

/** `@/lib/auth`: from the nearest folder above that holds it, by itself or under `src`. */
function aliased(from: string, rest: string, known: ReadonlySet<string>): string | null {
  const above = posix.dirname(from).split('/');
  for (let n = above.length; n >= 0; n--) {
    const dir = above.slice(0, n).join('/');
    for (const base of [posix.join(dir, rest), posix.join(dir, 'src', rest)]) if (candidates(base).some((c) => known.has(c))) return base;
  }
  return null;
}

/** A repo on disk. .gitignore is honoured, so what is not in git is not judged. A root that is no folder throws. */
export function openRepo(root: string, exclude: readonly string[] = []): Repo {
  if (!statSync(root).isDirectory()) throw new Error(`${root} is not a folder`);
  return repo(walk(root, { exclude }), (path) => {
    const abs = join(root, path);
    return statSync(abs).size > MAX_BYTES && CODE.test(path) ? '' : readFileSync(abs, 'utf8');
  });
}

/** The same out of memory. */
export function repoOf(files: Readonly<Record<string, string>>): Repo {
  return repo(Object.keys(files).toSorted(), (path) => files[path] ?? '');
}

/** Where the bracket that opens at `open` closes. The end of the text when it never does. */
export function closing(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i] ?? '';
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return i;
  }
  return code.length;
}

/** What stands between the brackets at `open`, split at its own commas, and where it closes. */
export function parts(code: string, open: number): { readonly list: readonly Range[]; readonly close: number } {
  const close = closing(code, open),
    list: Range[] = [];
  let depth = 0,
    from = open + 1;
  const add = (to: number): void => {
    let a = from,
      b = to;
    while (a < b && /\s/.test(code[a] ?? '')) a++;
    while (b > a && /\s/.test(code[b - 1] ?? '')) b--;
    if (b > a) list.push({ from: a, to: b });
  };
  for (let i = open + 1; i < close; i++) {
    const c = code[i] ?? '';
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      add(i);
      from = i + 1;
    }
  }
  add(close);
  return { list, close };
}

/** Where the expression that starts at `from` ends: at its `;`, its own `,`, the bracket around it, or a line that nothing carries on. */
export function expressionEnd(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i] ?? '';
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth < 0) return i;
    if (depth > 0) continue;
    if (c === ';' || c === ',') return i;
    if (
      c === '\n' &&
      code.slice(from, i).trim() !== '' &&
      !/(?:[=(,?:&|+]|=>)\s*$/.test(code.slice(Math.max(from, i - 20), i)) &&
      !/^\s*(?:[.?:&|+]|=>)/.test(code.slice(i, i + 80))
    )
      return i;
  }
  return code.length;
}

/** The text of a plain string literal, or null for anything else. */
export function literal(src: Source, { from, to }: Range): string | null {
  const said = src.said.slice(from, to),
    quote = said[0] ?? '';
  if (!'\'"`'.includes(quote) || quote === '' || said.at(-1) !== quote || said.length < 2) return null;
  return src.code.slice(from + 1, to - 1).trim() === '' && !/\$\{/.test(said) ? said.slice(1, -1) : null;
}

/** The value of `key` in the object that opens at `open`. A shorthand `{ key }` is its own value. */
export function property(src: Source, open: number, key: RegExp): Range | null {
  for (const one of parts(src.code, open).list) {
    const said = src.said.slice(one.from, one.to),
      named = /^(?:async\s+)?(?:(['"]?)([\w$-]+)\1)\s*(:|\(|$)/.exec(said);
    if (!named || !key.test(named[2] ?? '')) continue;
    if (named[3] !== ':') return one;
    const from = one.from + named[0].length;
    return { from: from + (/^\s*/.exec(src.code.slice(from, one.to))?.[0].length ?? 0), to: one.to };
  }
  return null;
}

const escaped = (name: string): string => name.replaceAll('$', String.raw`\$`);

/** What `name` is in this file: the whole function, or the right side of its `const`. */
export function local(src: Source, name: string): Range | null {
  if (!/^[\w$]+$/.test(name) || !src.code.includes(name)) return null;
  const n = escaped(name);
  const fn = new RegExp(String.raw`(?<![\w$.])function\s*\*?\s*${n}\s*(?:<[^>(]*>)?\s*\(`).exec(src.code);
  if (fn) return { from: fn.index, to: bodyEnd(src.code, fn.index + fn[0].length - 1) };
  const kept = new RegExp(String.raw`(?<![\w$.])(?:const|let|var)\s+${n}\s*(?::[^=;]+)?=(?![=>])\s*`).exec(src.code);
  if (kept) {
    const from = kept.index + kept[0].length;
    return { from, to: expressionEnd(src.code, from) };
  }
  // `{ create(req, res) { … } }` and `{ create: async (req) => … }`
  const method = new RegExp(String.raw`(?<=[{,;}\n]\s*)(?:(?:public|static|async|private)\s+)*${n}\s*(?::\s*(?=async\b|function\b|\())?(\()`).exec(
    src.code,
  );
  if (!method) return null;
  const at = method.index + method[0].length - 1,
    to = method[0].includes(':') ? expressionEnd(src.code, at) : bodyEnd(src.code, at);
  return /^\s*(?::[^{;=]*)?(?:\{|=>)/.test(src.code.slice(closing(src.code, at) + 1, closing(src.code, at) + 200))
    ? { from: method.index, to }
    : null;
}

/** The end of a function whose parameters open at `open`. */
function bodyEnd(code: string, open: number): number {
  const after = closing(code, open) + 1,
    brace = code.indexOf('{', after);
  if (brace < 0) return after;
  // `): Promise<{ ok: boolean }> {`: the brace of a type is not the body
  const end = closing(code, brace),
    again = /^\s*(?:\|[^{;]*|>+\s*|\[\]\s*)*\{/.exec(code.slice(end + 1, end + 200));
  return (again && !/[;)]/.test(code.slice(after, brace)) && /[<|:]/.test(code.slice(after, brace)) ? closing(code, end + again[0].length) : end) + 1;
}

/** The function around `at`, the outermost one, with its parameters. A script has none and is read whole. */
export function functionAround(code: string, at: number): Range {
  const open: number[] = [];
  for (let i = 0; i < at; i++) {
    const c = code[i] ?? '';
    if (c === '{') open.push(i);
    else if (c === '}') open.pop();
  }
  const body = open.find(
    (i) =>
      /(?:=>|\)\s*(?::[^={}();]*)?)\s*$/.test(code.slice(Math.max(0, i - 160), i)) &&
      !/(?:^|[^\w$.])(?:if|for|while|switch|catch)\s*\([^{}]*$/.test(code.slice(Math.max(0, i - 160), i)),
  );
  if (body === undefined) return { from: 0, to: code.length };
  return { from: Math.max(code.lastIndexOf('\n', body), code.lastIndexOf('}', body), 0), to: closing(code, body) + 1 };
}

export interface Found {
  readonly src: Source;
  readonly range: Range;
}

/** Follows a name to its code: in this file, or through imports and re-exports of this repo. Null when it lives in a package. */
export function follow(all: Repo, src: Source, name: string, hops = 4): Found | null {
  const [head = '', ...rest] = name.split('.'),
    last = rest.at(-1);
  if (hops === 0 || head === '') return null;
  const spec = imported(src, head);
  if (spec) {
    const path = all.resolve(src.path, spec.from),
      next = path === null ? null : all.source(path);
    return next ? follow(all, next, last ?? spec.name, hops - 1) : null;
  }
  if (last !== undefined && head !== 'this') {
    const object = local(src, head);
    if (object && src.code[object.from] !== '{') return null;
  }
  const range = local(src, last ?? head);
  if (range) return { src, range };
  if (last !== undefined) return null;
  for (const m of src.said.matchAll(/\bexport\s*(?:\{([^}]*)\}|\*)\s*from\s*(['"])([^'"\n]+)\2/g)) {
    const pair = (m[1] ?? '')
      .split(',')
      .map((one) => one.trim().split(/\s+as\s+/))
      .find((one) => (one[1] ?? one[0]) === name);
    if (m[1] !== undefined && !pair) continue;
    const path = all.resolve(src.path, m[3] ?? ''),
      next = path === null ? null : all.source(path);
    const found = next ? follow(all, next, pair?.[0] ?? name, hops - 1) : null;
    if (found) return found;
  }
  if (name !== 'default') return null;
  const def = /\bexport\s+default\s+(?:async\s+)?(function\b[^(]*\(|[\w$]+)/.exec(src.code);
  if (!def) return null;
  if (!def[1]?.startsWith('function')) return follow(all, src, def[1] ?? '', hops - 1);
  return { src, range: { from: def.index, to: bodyEnd(src.code, def.index + def[0].length - 1) } };
}

/** Where `name` is imported from in this file, and what it is called there. */
export function imported(src: Source, name: string): { readonly from: string; readonly name: string } | null {
  for (const m of src.said.matchAll(/\bimport\s+(?!type\b)([\w$*\s{},]+?)\s+from\s*(['"])([^'"\n]+)\2/g)) {
    const clause = m[1] ?? '',
      from = m[3] ?? '';
    if (new RegExp(String.raw`^${escaped(name)}\b|\*\s*as\s+${escaped(name)}\b`).test(clause)) return { from, name: 'default' };
    const pair = (/\{([^}]*)\}/.exec(clause)?.[1] ?? '')
      .split(',')
      .map((one) => one.trim().split(/\s+as\s+/))
      .find((one) => (one[1] ?? one[0]) === name);
    if (pair) return { from, name: pair[0] ?? name };
  }
  return null;
}

/** `path` without `/api`, a version and any parameter in front. */
export const segments = (path: string): readonly string[] => {
  const all = path
    .toLowerCase()
    .split(/[/?]/)
    .filter((s) => s !== '' && !/^\(.*\)$/.test(s));
  while (all[0] !== undefined && /^(?:api|rest|v\d+)$/.test(all[0])) all.shift();
  return all;
};
