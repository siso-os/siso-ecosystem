// HTTP route facts shared by the wire signals: routes the server declares, paths the client calls, paths a route
// manifest lists. Params (`:id`, `{id}`) normalise to `*` so `/v1/items/:id` and `/v1/items/{id}` compare equal.
import { isRecord, lineOf, stringsIn } from '../kit/index.ts';
import type { Facts, Hit, SourceFile } from '../kit/index.ts';
import { HTTP_ROUTE } from './def.ts';

interface PathHit { readonly path: string; readonly hit: Hit }

const SERVER_ROUTE = new RegExp([
  /\.(?:get|post|put|patch|delete|all|route|on)\s*\(\s*(?:['"](?:GET|POST|PUT|PATCH|DELETE)['"]\s*,\s*)?['"`](\/[^'"`?\s]*)/.source,
  /\b(?:path|route|pattern)\s*:\s*['"`](\/[^'"`?\s]*)['"`]|\bpathname\s*===?\s*['"`](\/[^'"`?\s]*)['"`]/.source,
].join('|'), 'g');
const CLIENT_CALL = /(?<![\w$.])fetch\s*\(\s*['"`](\/[^'"`?\s]*)|\b(?:api|client|http|request)\.(?:get|post|put|patch|delete)\s*\(\s*['"`](\/[^'"`?\s]*)/g;
const CLIENT_PATH = /(?:^|\/)(?:client|web|ui|frontend|app|board|pages|components)\//;

function norm(p: string): string {
  const cut = p.includes('${') ? p.slice(0, p.indexOf('${')) : p;
  const s = cut.replace(/\/:[\w$]+/g, '/*').replace(/\/\{[\w$]+\}/g, '/*').replace(/\/+$/, '');
  return s === '' ? '/' : s;
}

function collect(files: readonly SourceFile[], re: RegExp): PathHit[] {
  const out: PathHit[] = [];
  for (const f of files) {
    for (const m of f.noComments.matchAll(re)) {
      const p = m[1] ?? m[2] ?? m[3];
      if (p !== undefined) out.push({ path: norm(p), hit: { file: f.rel, line: lineOf(f, m.index) } });
    }
  }
  return out;
}

export function serverFiles(f: Facts): SourceFile[] {
  return f.prod.filter((x) => !x.ui && HTTP_ROUTE.test(x.noComments));
}

export function serverRoutes(f: Facts): PathHit[] {
  return collect(serverFiles(f), SERVER_ROUTE);
}

export function clientCalls(f: Facts): PathHit[] {
  return collect(f.prod.filter((x) => x.ui || CLIENT_PATH.test(x.rel)), CLIENT_CALL);
}

/** Same segments (`*` matches one segment either side), or the call is a dynamic prefix of the route. */
export function routeMatches(call: string, route: string): boolean {
  const a = call.split('/');
  const b = route.split('/');
  if (a.length === b.length && b.every((s, i) => s === '*' || a[i] === '*' || s === a[i])) return true;
  return route.startsWith(`${call}/`);
}

export function manifestFiles(f: Facts): SourceFile[] {
  return f.files.filter((x) => x.kind !== 'fixture' &&
    /^(?:openapi|swagger)[\w.-]*\.(?:json|ya?ml)$|route[\w-]*manifest[\w.-]*\.json$|^routes\.json$/i.test(x.base));
}

export function manifestPaths(f: Facts, files: readonly SourceFile[]): Set<string> {
  const out = new Set<string>();
  for (const x of files) {
    if (x.ext === 'json') {
      const j = f.json(x.rel);
      const paths = isRecord(j) && isRecord(j['paths']) ? Object.keys(j['paths']) : stringsIn(j);
      for (const p of paths) if (/^\/[\w/:{}.*-]*$/.test(p)) out.add(norm(p));
    } else {
      for (const m of x.text.matchAll(/^ {2}['"]?(\/[^'":\s]*)['"]?\s*:/gm)) out.add(norm(m[1] ?? '/'));
    }
  }
  return out;
}
