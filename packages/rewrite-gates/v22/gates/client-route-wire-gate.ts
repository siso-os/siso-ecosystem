// client-route-wire-gate: every HTTP call the frontend makes must hit a route the backend registers. Client calls
// are read statically (fetch('/x'), api.post('/x'), method from the init object); routes come from server source
// (app.get('/x'), { method, path } tables, ['GET', '/x'] tuples, 'GET /x' strings) and from JSON manifests (OpenAPI
// `paths` or [{ method, path }]). A guessed endpoint fails in well under a second with zero model tokens.
//   unknown-route    no registered route has this path
//   method-mismatch  the path exists, but not for this method
import { finding, isRecord, lineOf, readTree, report } from './shared.ts';
import type { Finding, GateReport, Tree } from './shared.ts';
import { extractStrings } from './ts-strings.ts';
import { callText, comparedRoutes, helperSites } from './screen-reads.ts';
import { normalizePath } from './route-path.ts';
import type { Route } from './route-path.ts';
export { normalizePath } from './route-path.ts';
export type { Route } from './route-path.ts';

const GATE = 'client-route-wire';

export interface RouteWireOptions {
  /** CLI checks require a nonempty inventory and a concrete door for each call. */
  readonly strict?: boolean;
  readonly clientRoots: readonly string[];
  readonly serverRoots: readonly string[];
  /** Repo-relative JSON files: OpenAPI documents or route-manifest arrays. */
  readonly manifests: readonly string[];
  /** Client paths under these prefixes are served elsewhere (static files, a proxy) and are not checked. */
  readonly ignorePrefixes: readonly string[];
  /** The app's own request functions, each with the method it sends unless the call names one: `{ "get": "GET", "send": "POST" }`. */
  readonly helpers?: Readonly<Record<string, string>>;
  /** A mount the screens write and the server strips before routing, such as `/api`. */
  readonly clientPrefixes?: readonly string[];
  /** Variables a hand-written server compares with: `path === '/x'`, `path.startsWith('/x/')`, `/^\/x\/(\w+)$/.exec(path)`. */
  readonly routeVariables?: readonly string[];
  /** Functions a server asks "is this the route?": `is('GET', '/x')`. */
  readonly routeMatchers?: readonly string[];
}


export interface ClientCall extends Route {
  readonly subject: string;
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ALL']);
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs)$/;
const isTest = (p: string): boolean => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p);
const under = (p: string, roots: readonly string[]): boolean => roots.some((r) => r === '' || p.startsWith(`${r.replace(/\/+$/, '')}/`));


function segmentsMatch(client: string, route: string): boolean {
  const c = client.split('/');
  const r = route.split('/');
  for (let i = 0; i < r.length; i += 1) {
    const rs = r[i] ?? '';
    if (rs === '*' || rs === '**') return true;
    const cs = c[i];
    if (cs === undefined) return false;
    if (rs !== cs && rs !== ':p') return false;
  }
  return c.length === r.length;
}

const BUILTINS: Readonly<Record<string, string>> = Object.fromEntries([
  ['fetch', 'GET'], ['window.fetch', 'GET'], ['globalThis.fetch', 'GET'], ['rpc', 'RPC'], ['client.rpc', 'RPC'], ['api.rpc', 'RPC'],
  ...['api', 'http', 'client', 'request', 'axios', 'ky'].flatMap((client) =>
    ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].map((method) => [`${client}.${method}`, method.toUpperCase()])),
]);

function readCalls(path: string, src: string, helpers: Readonly<Record<string, string>>) {
  const calls: ClientCall[] = [], unresolved: string[] = [];
  const mask = src.split('');
  const literals = new Map(extractStrings(src, mask).map((lit) => [lit.offset, lit.text]));
  const methods = { ...BUILTINS, ...helpers };
  for (const site of helperSites(mask.join(''), Object.keys(methods))) {
    const subject = `${path}:${lineOf(src, site.arg)}`;
    const value = literals.get(site.arg);
    const call = callText(src, site.open);
    const base = methods[site.name]?.toUpperCase() ?? 'GET';
    const rpc = base === 'RPC';
    if (value === undefined || !value || (rpc && value.includes('$X')) || !/^\(\s*(['"`])(?:\\.|(?!\1)[^\\])*\1\s*[,)]/.test(call)) {
      unresolved.push(subject);
      continue;
    }
    if (!rpc && /^(?:https?:)?\/\//i.test(value)) continue;
    if (!rpc && !value.startsWith('/')) { unresolved.push(subject); continue; }
    const named = /\bmethod\s*:\s*['"`](\w+)['"`]/.exec(call) ?? /,\s*['"`](GET|POST|PUT|PATCH|DELETE)['"`]\s*\)$/.exec(call);
    if (!rpc && /\bmethod\s*:/.test(call) && !named) { unresolved.push(subject); continue; }
    const method = rpc || site.name.includes('.') && !site.name.endsWith('.fetch') ? base : (named?.[1] ?? base).toUpperCase();
    calls.push({ method, path: rpc ? value : normalizePath(value), subject });
  }
  return { calls, unresolved };
}

export function clientCalls(path: string, src: string, helpers: Readonly<Record<string, string>> = {}): ClientCall[] {
  return readCalls(path, src, helpers).calls;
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
  const mask = src.split('');
  const literals = extractStrings(src, mask);
  for (const m of src.matchAll(/\b(?:server\.rpc|router\.rpc|rpc\.register|registerRpc)\s*\(\s*['"`]([^'"`]+)['"`]/g)) {
    if (mask[m.index] !== ' ') out.push({ method: 'RPC', path: m[1] ?? '' });
  }
  for (const re of SERVER_PATTERNS) for (const m of src.matchAll(re)) if (mask[m.index] !== ' ') add(m[1] ?? '', m[2] ?? '');
  for (const m of src.matchAll(PATH_FIRST)) if (mask[m.index] !== ' ') add(m[2] ?? '', m[1] ?? '');
  for (const lit of literals) {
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
    if (typeof method === 'string' && typeof path === 'string') {
      const verb = method.toUpperCase();
      out.push({ method: verb, path: verb === 'RPC' ? path : normalizePath(path) });
    }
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
  const unresolved: string[] = [];
  for (const [path, src] of [...files].toSorted((a, b) => a[0].localeCompare(b[0]))) {
    if (options.manifests.includes(path)) {
      const parsed = parseJson(src);
      if (parsed.ok) routes.push(...manifestRoutes(parsed.value));
      else bad.push(path);
      continue;
    }
    if (!SOURCE.test(path) || isTest(path)) continue;
    if (under(path, options.serverRoots)) {
      routes.push(...serverRoutes(src), ...comparedRoutes(src, options.routeVariables ?? [], options.routeMatchers));
    }
    if (!under(path, options.clientRoots)) continue;
    const read = readCalls(path, src, options.helpers ?? {});
    calls.push(...read.calls);
    // A server's own `send(reply)` is not a screen call, though it shares the name.
    if (!under(path, options.serverRoots)) unresolved.push(...read.unresolved);
  }
  const notFollowed = unresolved.length;
  const checked = calls.filter((c) => c.method === 'RPC' || !options.ignorePrefixes.some((p) => c.path.startsWith(p)));
  const stats = { clientCalls: calls.length, checked: checked.length, routes: routes.length, notFollowed };
  const evidence = options.strict ? 'hard' : 'soft';
  const findings: Finding[] = bad.map((p) => finding(GATE, 'bad-manifest', 'hard', p, 'route manifest is not valid JSON'));
  if (options.strict) for (const at of unresolved) findings.push(finding(GATE, 'unresolved-call', 'hard', at, 'cannot prove the call target or method'));
  if (routes.length === 0) {
    findings.push(finding(GATE, 'no-routes', evidence, '.', 'no backend routes or manifests found; nothing to check client calls against'));
    return report(GATE, findings, { ...stats, prefixOnly: 0 });
  }
  if (checked.length === 0) findings.push(finding(GATE, 'no-client-calls', evidence, '.', 'no screen call was found; nothing was checked'));
  let prefixOnly = 0;
  for (const written of checked) {
    if (written.method === 'RPC') {
      if (!routes.some((r) => r.method === 'RPC' && r.path === written.path)) {
        findings.push(finding(GATE, 'unknown-rpc', 'hard', written.subject, `no RPC procedure named ${written.path}`));
      }
      continue;
    }
    const mount = (options.clientPrefixes ?? []).find((p) => written.path === p || written.path.startsWith(`${p}/`));
    const call = mount === undefined ? written : { ...written, path: written.path.slice(mount.length) || '/' };
    const samePath = routes.filter((r) => r.method !== 'RPC' && segmentsMatch(call.path, r.path));
    const compatible = samePath.filter((r) => methodOk(call.method, r.method));
    if (compatible.length > 0 && compatible.every((r) => r.path.endsWith('/**'))) {
      prefixOnly += 1;
      if (options.strict) findings.push(finding(GATE, 'prefix-only', 'hard', call.subject, `only a prefix matches ${call.method} ${call.path}`));
    }
    if (samePath.length === 0) {
      findings.push(finding(GATE, 'unknown-route', 'hard', call.subject, `${call.method} ${call.path} is not a registered backend route`));
    } else if (compatible.length === 0) {
      const have = [...new Set(samePath.map((r) => r.method))].toSorted().join(', ');
      findings.push(finding(GATE, 'method-mismatch', 'hard', call.subject, `${call.method} ${call.path}: route exists only for ${have}`));
    }
  }
  return report(GATE, findings, { ...stats, prefixOnly });
}

/** The `routeWire` section of a settings file, as options. */
export function routeWireOptions(part: Record<string, unknown>): RouteWireOptions {
  const list = (key: string): string[] => {
    const v = part[key];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  };
  const helpers: Record<string, string> = {};
  for (const [name, method] of Object.entries(isRecord(part['helpers']) ? part['helpers'] : {})) {
    if (typeof method === 'string') helpers[name] = method;
  }
  return {
    strict: true, clientRoots: list('clientRoots'), serverRoots: list('serverRoots'), manifests: list('manifests'), ignorePrefixes: list('ignorePrefixes'),
    helpers, clientPrefixes: list('clientPrefixes'), routeVariables: list('routeVariables'), routeMatchers: list('routeMatchers'),
  };
}

export function checkRouteWireAt(root: string, options: RouteWireOptions): GateReport {
  return checkRouteWire(readTree(root, ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.json']), options);
}
