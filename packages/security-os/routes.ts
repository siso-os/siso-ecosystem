// SPDX-License-Identifier: MIT
// Finds the doors of a server: Express, Hono, Fastify, Koa and their like, route tables, and Next.js and SvelteKit route files.
import type { Found, Range, Repo, Source } from './source.ts';
import { closing, expressionEnd, follow, imported, literal, local, parts, property } from './source.ts';

export interface Route {
  readonly method: string;
  readonly path: string;
  readonly src: Source;
  readonly at: number;
  /** The router it hangs on, or null for a file or a table. */
  readonly on: string | null;
  /** What stands between the path and the handler: middleware and options. */
  readonly before: readonly Range[];
  readonly handler: Range;
  /** The object it is a row of, when that has a name: whoever looks a row up there may ask first. */
  readonly table?: string;
}

const METHOD = 'get|post|put|patch|delete|del|all';
const CALLED = new RegExp(String.raw`(?<![\w$])((?:[\w$]+\.)*[\w$]+)\s*\.\s*(${METHOD})\s*(?:<[^()]*>)?\s*\(`, 'g');
const CHAINED = new RegExp(String.raw`^\s*\.\s*(${METHOD})\s*\(`);
export const SERVER_NAME = /(?:^|\.)(?:app|router|routes?|api|server|fastify|hono)$|(?:Router|App|Routes|Api|Server)$/;
const MAKES_SERVER = new RegExp(
  String.raw`^(?:await\s+)?(?:new\s+(?:\w+\.)?(?:Hono|OpenAPIHono|Elysia|Router|Koa\w*)\b|(?:express|fastify|Fastify` +
    String.raw`|Router|express\.Router|polka|restify\.\w+)\s*(?:<[^()]*>)?\()`,
);
const TYPED_SERVER = String.raw`\s*:\s*(?:\w+\.)?(?:Express|Application|Router|IRouter|Hono|OpenAPIHono|FastifyInstance|Elysia)\b`;
const FUNCTION = /^(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>)/;
/** What a server's handler is given. `'POST /x': (id) => key(id)` in a client is only a list of addresses. */
const TAKES_REQUEST = /^(?:async\s*)?(?:function\b[^(]*)?\(?\s*(?:\{|(?:_?req|request|c|ctx|context|r|b|body|event|_)\b)/;
const SERVES = /\bcreate(?:Secure)?Server\s*\(|\bserve\s*\(|\.\s*listen\s*\(/;
const NAME = /^[\w$]+(?:\.[\w$]+)*$/;
const ABOUT = new RegExp(
  String.raw`\.\s*(?:get|post|put|patch|delete|del|all|route)\s*(?:<[^()]*>)?\s*\(|\bmethod\s*:|['"\x60](?:GET|POST` +
    String.raw`|PUT|PATCH|DELETE)\s+\/|\b(?:GET|POST|PUT|PATCH|DELETE)\b`,
);

/** The function a range holds, or the one that it names. Null when it is in a package, or cannot be read. */
export function handlerOf(all: Repo, src: Source, range: Range): Found | null {
  const code = src.code.slice(range.from, range.to);
  return NAME.test(code) ? follow(all, src, code) : { src, range };
}

/** `const app = new Hono()`, `(app: FastifyInstance) =>`: then even `app.post('/x', named)` is a door and not a call to one. */
function isServer(src: Source, name: string): boolean {
  if (!/^[\w$]+$/.test(name)) return false;
  const made = local(src, name);
  return (
    (made !== null && MAKES_SERVER.test(src.code.slice(made.from, made.to))) ||
    new RegExp(String.raw`[(,]\s*${name.replaceAll('$', String.raw`\$`)}${TYPED_SERVER}`).test(src.code)
  );
}

function called(src: Source): Route[] {
  const servers = new Map<string, boolean>(),
    out: Route[] = [];
  const known = (name: string): boolean => {
    const have = servers.get(name) ?? isServer(src, name);
    servers.set(name, have);
    return have;
  };
  /** One `.post(…)`. A client's `api.post('/x', data)` looks the same, so without a known server the last part has to be a function. */
  const door = (at: number, on: string, method: string, open: number, path: string | null): number => {
    const { list, close } = parts(src.code, open),
      own = path ?? (list[0] ? literal(src, list[0]) : null),
      rest = path === null ? list.slice(1) : list;
    const handler = rest.at(-1);
    if (own === null || !/^[/*]/.test(own) || !handler) return close;
    const written = src.code.slice(handler.from, handler.to),
      inline = FUNCTION.test(written);
    if (inline ? known(on) || SERVER_NAME.test(on) : known(on) && (NAME.test(written) || /^[\w$.]+\s*\(/.test(written))) {
      out.push({ method: method === 'del' ? 'DELETE' : method.toUpperCase(), path: own, src, at, on, before: rest.slice(0, -1), handler });
    }
    return close;
  };
  for (const m of src.code.matchAll(CALLED)) {
    let close = door(m.index, m[1] ?? '', m[2] ?? '', m.index + m[0].length - 1, null);
    for (let next = CHAINED.exec(src.code.slice(close + 1, close + 80)); next; next = CHAINED.exec(src.code.slice(close + 1, close + 80))) {
      const open = close + next[0].length;
      close = door(close + 1, m[1] ?? '', next[1] ?? '', open, null); // new Hono().get(…).post(…)
    }
  }
  for (const m of src.code.matchAll(/(?<![\w$])([\w$]+)\s*\.\s*route\s*\(/g)) {
    const open = m.index + m[0].length - 1,
      { list, close } = parts(src.code, open),
      path = list[0] ? literal(src, list[0]) : null;
    if (path === null) continue; // `fastify.route({ … })` is read as a table row
    let end = close;
    for (let next = CHAINED.exec(src.code.slice(end + 1, end + 80)); next; next = CHAINED.exec(src.code.slice(end + 1, end + 80))) {
      end = door(end + 1, m[1] ?? '', next[1] ?? '', end + next[0].length, path); // router.route('/x').get(…).post(…)
    }
  }
  return out;
}

/** `{ method: 'POST', path: '/x', handler }` and `'POST /x': handler`. */
function tabled(all: Repo, src: Source): Route[] {
  const out: Route[] = [];
  for (const m of src.said.matchAll(/\bmethod\s*:\s*(['"`])(GET|POST|PUT|PATCH|DELETE)\1/g)) {
    if (src.code.slice(m.index, m.index + 6) !== 'method') continue;
    const open = opening(src.code, m.index),
      path = open < 0 ? null : property(src, open, /^(?:path|url|route|pattern)$/);
    const handler = open < 0 ? null : property(src, open, /^(?:handler|handle|run|execute|action)$/),
      own = path ? literal(src, path) : null;
    if (own === null || !own.startsWith('/') || !handler) continue;
    out.push({ method: m[2] ?? '', path: own, src, at: open, on: null, before: [{ from: open, to: closing(src.code, open) + 1 }], handler });
  }
  for (const m of src.said.matchAll(/(['"`])(GET|POST|PUT|PATCH|DELETE)\s+(\/[^'"`\n]*)\1\s*:\s*/g)) {
    if (src.code[m.index] !== m[1]) continue;
    const from = m.index + m[0].length,
      handler = { from, to: expressionEnd(src.code, from) },
      written = src.code.slice(from, handler.to).trim();
    if (!FUNCTION.test(written) && !(NAME.test(written) && isFunction(follow(all, src, written)))) continue;
    if (!SERVES.test(src.code) && !(FUNCTION.test(written) && TAKES_REQUEST.test(written))) continue;
    const open = opening(src.code, m.index),
      table = /([\w$]+)\s*(?::[^=;]+)?=\s*$/.exec(src.code.slice(Math.max(0, open - 200), Math.max(0, open)))?.[1];
    out.push({ method: m[2] ?? '', path: m[3] ?? '', src, at: m.index, on: null, before: [], handler, ...(table === undefined ? {} : { table }) });
  }
  return out;
}

const isFunction = (found: Found | null): boolean =>
  found !== null && /^(?:async\s*)?(?:function\b|\([^]*?=>|[\w$]+\s*(?:=>|\())/.test(found.src.code.slice(found.range.from, found.range.to));

/** The `{` around `at`. */
function opening(code: string, at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = code[i] ?? '';
    if (')]}'.includes(c)) depth++;
    else if ('([{'.includes(c) && --depth < 0) return c === '{' ? i : -1;
  }
  return -1;
}

/** The address a file answers at by where it lies: `app/api/orders/[id]/route.ts`, `src/routes/orders/+server.ts`. */
export function filedAt(path: string): string | null {
  const next =
    /(?:^|\/)src\/app\/(.*\/)?route\.[jt]sx?$/.exec(path) ??
    /(?:^|\/)app\/(.*\/)?route\.[jt]sx?$/.exec(path) ??
    /(?:^|\/)src\/routes\/(.*\/)?\+server\.[jt]s$/.exec(path);
  if (next)
    return `/${(next[1] ?? '')
      .replace(/\/$/, '')
      .split('/')
      .filter((s) => !/^\(.*\)$/.test(s))
      .join('/')}`;
  const old = /(?:^|\/)pages\/(api\/.*)\.[jt]sx?$/.exec(path);
  return old ? `/${(old[1] ?? '').replace(/\/index$/, '')}` : null;
}

function filed(src: Source): Route[] {
  const path = filedAt(src.path);
  if (path === null) return [];
  const out: Route[] = [];
  for (const m of src.code.matchAll(/\bexport\s+(?:async\s+)?(?:function\s+(GET|POST|PUT|PATCH|DELETE)\b|const\s+(GET|POST|PUT|PATCH|DELETE)\b)/g)) {
    const method = m[1] ?? m[2] ?? '',
      handler = local(src, method);
    if (handler) out.push({ method, path, src, at: m.index, on: null, before: [], handler });
  }
  const old = /\bexport\s+default\b\s*/.exec(src.code);
  if (old && /(?:^|\/)pages\/api\//.test(src.path)) {
    const from = old.index + old[0].length,
      named = /^(?:async\s+)?function\s+([\w$]+)|^([\w$]+)\s*;?\s*$/.exec(src.code.slice(from)),
      name = named?.[1] ?? named?.[2];
    const handler = (name === undefined ? null : local(src, name)) ?? { from, to: src.code.length };
    out.push({ method: 'ALL', path, src, at: old.index, on: null, before: [], handler });
  }
  return out;
}

/** Every door in the repo, in the order of its files. A file that pretends to be a server for tests (msw, nock) has none. */
export function findRoutes(all: Repo): readonly Route[] {
  return all
    .sources(ABOUT)
    .filter((src) => !imported(src, 'setupServer') && !/['"](?:msw|nock)(?:\/|['"])/.test(src.said))
    .flatMap((src) => {
      const seen = new Set<string>();
      return [...called(src), ...tabled(all, src), ...filed(src)].filter((r) => {
        const id = `${r.method} ${r.path} ${r.handler.from}`;
        return !seen.has(id) && seen.add(id);
      });
    });
}
