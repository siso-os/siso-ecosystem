// What the route gate reads in an app that wraps its requests and routes by hand: calls of the app's own helpers
// (`get<T>('/x')`), and server routes written as comparisons (`path === '/x'`, `is('GET', '/x')`, a pattern's `exec`).
import { extractStrings } from './ts-strings.ts';
import { normalizePath } from './route-path.ts';
import type { Route } from './route-path.ts';

/** The call that opens at `open`, up to its closing bracket. */
export function callText(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length && i < open + 4000; i += 1) {
    const c = src[i] ?? '';
    if (c === "'" || c === '"' || c === '`') {
      for (i += 1; i < src.length && src[i] !== c; i += 1) if (src[i] === '\\') i += 1;
    } else if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return src.slice(open, open + 400);
}

const GENERIC = String.raw`(?:<(?:[^<>()]|<(?:[^<>]|<[^<>]*>)*>|\([^()]*\))*>)?`;

/** Every call of a named helper, with the offset of the first thing inside its brackets. */
export function helperSites(src: string, names: readonly string[]): { readonly name: string; readonly open: number; readonly arg: number }[] {
  if (names.length === 0) return [];
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(String.raw`(?<![\w.$])(${escaped.join('|')})\s*${GENERIC}\s*\(\s*`, 'g');
  return [...src.matchAll(re)]
    .filter((m) => !/\bfunction\s+$/.test(src.slice(Math.max(0, m.index - 12), m.index)))
    .map((m) => ({ name: m[1] ?? '', open: m.index + m[0].lastIndexOf('('), arg: m.index + m[0].length }));
}

/** `/^\/steps\/([^/]+)$/` as a path pattern, or null when it says more than a path can. */
function regexPath(source: string): string | null {
  const path = source.replace(/\\\//g, '/').replace(/\((?:\?:)?(?:\\.|\[(?:\\.|[^\]])*\]|[^()\\[])*\)/g, ':p').replace(/\\\./g, '.');
  return /^(?:\/(?::p|[\w.-]*))+$/.test(path) ? path : null;
}

/** Routes a hand-written server makes by comparing the address itself. */
export function comparedRoutes(src: string, variables: readonly string[], matchers: readonly string[] = []): Route[] {
  if (!variables.length && !matchers.length) return [];
  const mask = src.split('');
  extractStrings(src, mask);
  const asked = matchers.length === 0 ? [] : [...src.matchAll(new RegExp(
    String.raw`(?<![\w.$])(?:${matchers.join('|')})\(\s*['"](\w+)['"]\s*,\s*['"](\/[^'"]*)['"]`, 'g',
  ))].filter((m) => mask[m.index] !== ' ').map((m) => ({ method: (m[1] ?? '').toUpperCase(), path: normalizePath(m[2] ?? '') }));
  if (variables.length === 0) return asked;
  const names = `(?:${variables.join('|')})`;
  const out: Route[] = [...asked];
  // The method named in the same condition; a condition that names none answers every method.
  const methodsAt = (at: number): string[] => {
    const start = src.lastIndexOf('\n', at) + 1;
    const end = src.indexOf('\n', at);
    const line = src.slice(start, end < 0 ? src.length : end);
    const here = at - start;
    const from = Math.max(line.lastIndexOf('if (', here), line.lastIndexOf('{', here), 0);
    const to = line.indexOf(') ', here);
    const found = [...line.slice(from, to < 0 ? line.length : to + 1).matchAll(/method\s*===?\s*['"](\w+)['"]/g)].map((m) => (m[1] ?? '').toUpperCase());
    return found.length === 0 ? ['ALL'] : found;
  };
  const add = (at: number, path: string): void => { for (const method of methodsAt(at)) out.push({ method, path }); };
  for (const m of src.matchAll(new RegExp(String.raw`\b${names}\s*===?\s*['"\x60](\/[^'"\x60]*)['"\x60]`, 'g'))) {
    if (mask[m.index] !== ' ') add(m.index, normalizePath((m[1] ?? '').replace(/\$\{[^}]*\}/g, ':p')));
  }
  for (const m of src.matchAll(new RegExp(String.raw`\b${names}\.startsWith\(\s*['"](\/[^'"]*)['"]`, 'g'))) {
    if (mask[m.index] !== ' ') add(m.index, `${normalizePath(m[1] ?? '').replace(/\/$/, '')}/**`);
  }
  const literal = String.raw`\/\^((?:\\.|\[(?:\\.|[^\]])*\]|[^\/\n\\[])+)\$\/[a-z]*`;
  for (const m of src.matchAll(new RegExp(String.raw`${literal}\.(?:exec|test)\(\s*${names}\b`, 'g'))) {
    if (mask[m.index + m[0].lastIndexOf('.')] !== '.') continue;
    const written = m[1] ?? '';
    // `(\/try)?` is two routes: one with the part and one without it.
    const optional = /\(((?:\\.|[^()\\])*)\)\?/;
    const variants = optional.test(written) ? [written.replace(optional, ''), written.replace(optional, '$1')] : [written];
    for (const path of variants.map(regexPath)) if (path !== null) add(m.index, path);
  }
  return out;
}
