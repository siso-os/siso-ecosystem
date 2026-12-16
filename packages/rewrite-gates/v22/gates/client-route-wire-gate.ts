// client-route-wire-gate: every HTTP call the frontend makes must hit a route the backend registers. Client calls
// are read statically (fetch('/x'), api.post('/x'), method from the init object); routes come from server source
// (app.get('/x'), { method, path } tables, ['GET', '/x'] tuples, 'GET /x' strings) and from JSON manifests (OpenAPI
// `paths` or [{ method, path }]). A guessed endpoint fails in well under a second with zero model tokens.
//   unknown-route    no registered route has this path
//   method-mismatch  the path exists, but not for this method
import { finding, isRecord, lineOf, readTree, report } from './shared.ts';
import type { Finding, GateReport, Tree } from './shared.ts';
import { extractStrings } from './ts-strings.ts';

const GATE = 'client-route-wire';

export interface RouteWireOptions {
  readonly clientRoots: readonly string[];
  readonly serverRoots: readonly string[];
  /** Repo-relative JSON files: OpenAPI documents or route-manifest arrays. */
  readonly manifests: readonly string[];
  /** Client paths under these prefixes are served elsewhere (static files, a proxy) and are not checked. */
  readonly ignorePrefixes: readonly string[];
}

export interface Route {
  readonly method: string;
  readonly path: string;
}

export interface ClientCall extends Route {
  readonly subject: string;
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL']);
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs)$/;
const isTest = (p: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p);
const under = (p: string, roots: readonly string[]): boolean => roots.some((r) => r === '' || p.startsWith(`${r.replace(/\/+$/, '')}/`));

/** `/a/${id}/b?x=1` and `/a/:id/b` and `/a/{id}/b` all become `/a/:p/b`. */
export function normalizePath(path: string): string {
  const bare = path.split(/[?#]/)[0] ?? '';
  const segs = bare.split('/').filter((s) => s !== '').map((s) => (/^:|^\{.*\}$|\$X/.test(s) ? ':p' : s));
  return `/${segs.join('/')}`;
}

function segmentsMatch(client: string, route: string): boolean {
  const c = client.split('/');
  const r = route.split('/');
  for (let i = 0; i < r.length; i += 1) {
    const rs = r[i] ?? '';
    if (rs === '*' || rs === '**') return true;
    const cs = c[i];
    if (cs === undefined) return false;
    if (rs !== cs && rs !== ':p' && cs !== ':p') return false;
  }
  return c.length === r.length;
}

const CALL_BEFORE = /(?:\bfetch|\b(?:api|http|client|request|axios|ky)\.(get|post|put|patch|delete|head))\s*\(\s*$/i;

export function clientCalls(path: string, src: string): ClientCall[] {
  const out: ClientCall[] = [];
  for (const lit of extractStrings(src)) {
    if (!lit.text.startsWith('/') || lit.text.startsWith('//')) continue;
    const before = CALL_BEFORE.exec(src.slice(Math.max(0, lit.offset - 40), lit.offset));
    if (before === null) continue;
    let method = (before[1] ?? '').toUpperCase();
    if (method === '') {
      const after = src.slice(lit.offset, lit.offset + 400);
      const m = /\bmethod\s*:\s*['"`](\w+)['"`]/.exec(after.split(/\bfetch\s*\(/)[0] ?? '');
      method = (m?.[1] ?? 'GET').toUpperCase();
    }
    out.push({ method, path: normalizePath(lit.text), subject: `${path}:${lineOf(src, lit.offset)}` });
  }
  return out;
}

const SERVER_PATTERNS: readonly RegExp[] = [
  /\b(?:app|router|server|fastify|api|routes|r|hono)\.(get|post|put|patch|delete|head|options|all)\s*\(\s*['"`](\/[^'"`]*)['"`]/gi,
  /\.on\s*\(\s*['"`](\w+)['"`]\s*,\s*['"`](\/[^'"`]*)['"`]/gi,
  /\[\s*['"`](GET|POST|PUT|PATCH|DELETE|HEAD|ALL)['"`]\s*,\s*['"`](\/[^'"`]*)['"`]/g,
  /\bmethod\s*:\s*['"`](\w+)['"`]\s*,\s*(?:path|url|route|pattern)\s*:\s*['"`](\/[^'"`]*)['"`]/gi,
];
const PATH_FIRST = /\b(?:path|url|route|pattern)\s*:\s*['"`](\/[^'"`]*)['"`]\s*,\s*method\s*:\s*['"`](\w+)['"`]/gi;

export function serverRoutes(src: string): Route[] {
  const out: Route[] = [];
  const add = (method: string, path: string): void => {
    const m = method.toUpperCase();
    if (METHODS.has(m)) out.push({ method: m, path: normalizePath(path) });
  };
  for (const re of SERVER_PATTERNS) for (const m of src.matchAll(re)) add(m[1] ?? '', m[2] ?? '');
  for (const m of src.matchAll(PATH_FIRST)) add(m[2] ?? '', m[1] ?? '');
  for (const lit of extractStrings(src)) {
    const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD|ALL) (\/\S*)$/.exec(lit.text);
    if (m !== null) add(m[1] ?? '', m[2] ?? '');
  }
  return out;
}

/** OpenAPI `paths`, a bare array, or `{ routes: [...] }` of `{ method, path }`. */
export function manifestRoutes(json: unknown): Route[] {
  const out: Route[] = [];
  if (isRecord(json) && isRecord(json['paths'])) {
    for (const [path, ops] of Object.entries(json['paths'])) {
      if (!isRecord(ops)) continue;
      for (const method of Object.keys(ops)) if (METHODS.has(method.toUpperCase())) out.push({ method: method.toUpperCase(), path: normalizePath(path) });
    }
    return out;
  }
  let list: unknown[] = [];
  if (Array.isArray(json)) list = json;
  else if (isRecord(json) && Array.isArray(json['routes'])) list = json['routes'];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const method = item['method'];
    const path = item['path'];
    if (typeof method === 'string' && typeof path === 'string') out.push({ method: method.toUpperCase(), path: normalizePath(path) });
  }
  return out;
}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function methodOk(client: string, route: string): boolean {
  return route === client || route === 'ALL' || (client === 'HEAD' && route === 'GET');
}

export function checkRouteWire(files: Tree, options: RouteWireOptions): GateReport {
  const routes: Route[] = [];
  const calls: ClientCall[] = [];
  const bad: string[] = [];
  for (const [path, src] of [...files].toSorted((a, b) => a[0].localeCompare(b[0]))) {
    if (options.manifests.includes(path)) {
      const parsed = parseJson(src);
      if (parsed.ok) routes.push(...manifestRoutes(parsed.value));
      else bad.push(path);
      continue;
    }
    if (!SOURCE.test(path) || isTest(path)) continue;
    if (under(path, options.serverRoots)) routes.push(...serverRoutes(src));
    if (under(path, options.clientRoots)) calls.push(...clientCalls(path, src));
  }
  const findings: Finding[] = bad.map((p) => finding(GATE, 'bad-manifest', 'hard', p, 'route manifest is not valid JSON'));
  if (routes.length === 0) {
    findings.push(finding(GATE, 'no-routes', 'soft', '.', 'no backend routes or manifests found; nothing to check client calls against'));
    return report(GATE, findings, { clientCalls: calls.length, routes: 0 });
  }
  for (const call of calls) {
    if (options.ignorePrefixes.some((p) => call.path.startsWith(p))) continue;
    const samePath = routes.filter((r) => segmentsMatch(call.path, r.path));
    if (samePath.length === 0) {
      findings.push(finding(GATE, 'unknown-route', 'hard', call.subject, `${call.method} ${call.path} is not a registered backend route`));
    } else if (!samePath.some((r) => methodOk(call.method, r.method))) {
      const have = [...new Set(samePath.map((r) => r.method))].toSorted().join(', ');
      findings.push(finding(GATE, 'method-mismatch', 'hard', call.subject, `${call.method} ${call.path}: route exists only for ${have}`));
    }
  }
  return report(GATE, findings, { clientCalls: calls.length, routes: routes.length });
}

export function checkRouteWireAt(root: string, options: RouteWireOptions): GateReport {
  return checkRouteWire(readTree(root, ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.json']), options);
}
