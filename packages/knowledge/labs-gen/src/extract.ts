// Pulls imports, exports (contracts) and HTTP endpoints out of comment-stripped code.
//
// FIX (cross-family audit finding 4): the old endpoint regex took ANY `x.put('/')` for a route, so a lexer helper
// `s.put('/')` in poteto-audit showed up as two fake `PUT /` endpoints. An endpoint now needs an explicit
// route-registering receiver (app, router, api, server, routes, or a name ending in one of them) or an object
// literal passed to createRoute(...). A one-letter helper named `s` is never a router.
import { lineIndex, strip, stringMask } from './strip.ts';

export interface ImportRef { spec: string; line: number; typeOnly: boolean }
export interface ExportRef { name: string; kind: string; line: number; from?: string }
export interface EndpointRef { method: string; path: string; line: number; via: string }
export interface SourceInfo { loc: number; imports: ImportRef[]; exports: ExportRef[]; endpoints: EndpointRef[] }

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const IMPORT_RXS: { rx: RegExp; spec: number; type?: number }[] = [
  { rx: /\bimport\s+(type\s+)?(?:[\w$]+\s*,\s*)?(?:\*\s+as\s+[\w$]+|\{[^}]*\}|[\w$]+)\s*from\s*(['"])([^'"\n]+)\2/g, spec: 3, type: 1 },
  { rx: /\bimport\s*(['"])([^'"\n]+)\1/g, spec: 2 },
  { rx: /\bexport\s+(type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"])([^'"\n]+)\2/g, spec: 3, type: 1 },
  { rx: /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g, spec: 2 },
  { rx: /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g, spec: 2 },
];

export function parseImports(code: string, lineOf: (o: number) => number): ImportRef[] {
  const seen = new Map<string, ImportRef>();
  for (const { rx, spec, type } of IMPORT_RXS) {
    rx.lastIndex = 0;
    for (let m = rx.exec(code); m; m = rx.exec(code)) {
      const line = lineOf(m.index);
      const s = m[spec] ?? '';
      const key = `${s}@${line}`;
      if (!seen.has(key)) seen.set(key, { spec: s, line, typeOnly: Boolean(type && m[type]) });
    }
  }
  return [...seen.values()].toSorted((a, b) => a.line - b.line || cmp(a.spec, b.spec));
}

const DECL_RX = /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(async\s+function\*?|function\*?|class|interface|enum|const\s+enum|namespace)\s+([A-Za-z_$][\w$]*)/g;
const VAR_RX = /\bexport\s+(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)/g;
const TYPE_RX = /\bexport\s+type\s+([A-Za-z_$][\w$]*)/g;
const DEFAULT_RX = /\bexport\s+default\b/g;
const LIST_RX = /\bexport\s+(?:type\s+)?\{([^}]*)\}(?:\s*from\s*(['"])([^'"\n]+)\2)?/g;
const STAR_RX = /\bexport\s+\*(?:\s+as\s+([\w$]+))?\s*from\s*(['"])([^'"\n]+)\2/g;

const declKind = (raw: string): string => {
  const k = raw.replace(/\s+/g, ' ').replace('async ', '').replace('*', '');
  return k === 'const enum' ? 'enum' : k;
};

export function parseExports(code: string, lineOf: (o: number) => number): ExportRef[] {
  const out: ExportRef[] = [];
  const add = (name: string, kind: string, offset: number, from?: string): void => {
    out.push({ name, kind, line: lineOf(offset), ...(from ? { from } : {}) });
  };
  for (const rx of [DECL_RX, VAR_RX, TYPE_RX, DEFAULT_RX, LIST_RX, STAR_RX]) rx.lastIndex = 0;
  for (let m = DECL_RX.exec(code); m; m = DECL_RX.exec(code)) add(m[2] ?? '', declKind(m[1] ?? ''), m.index);
  for (let m = VAR_RX.exec(code); m; m = VAR_RX.exec(code)) {
    const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 240);
    let kind = 'const';
    if (/^\s*(?::[^=]+)?=\s*(?:z|v)\.[a-zA-Z]/.test(rest)) kind = 'schema';
    else if (/^\s*(?::[^=]+)?=\s*createRoute\s*\(/.test(rest)) kind = 'route';
    else if (/^\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>/.test(rest)) kind = 'function';
    add(m[2] ?? '', kind, m.index);
  }
  for (let m = TYPE_RX.exec(code); m; m = TYPE_RX.exec(code)) {
    const rest = (code.slice(m.index + m[0].length, m.index + m[0].length + 240).split(/;|\n\s*(?:export|import)\b/)[0]) ?? '';
    add(m[1] ?? '', /__brand|\bBrand<|unique symbol/.test(rest) ? 'branded-type' : 'type', m.index);
  }
  for (let m = DEFAULT_RX.exec(code); m; m = DEFAULT_RX.exec(code)) add('default', 'default', m.index);
  for (let m = LIST_RX.exec(code); m; m = LIST_RX.exec(code)) {
    for (const part of (m[1] ?? '').split(',')) {
      const t = part.trim().replace(/^type\s+/, '');
      if (!t) continue;
      add(t.includes(' as ') ? (t.split(/\s+as\s+/)[1] ?? t).trim() : t, 'reexport', m.index, m[3]);
    }
  }
  for (let m = STAR_RX.exec(code); m; m = STAR_RX.exec(code)) add(m[1] ?? '*', 'reexport-all', m.index, m[3]);
  return out.toSorted((a, b) => a.line - b.line || cmp(a.name, b.name));
}

/** A receiver counts as a router only when it is named like one. Single letters and arbitrary helpers do not. */
const ROUTER_NAME = /^(?:app|router|api|server|routes?|fastify|hono|express|koa)$|(?:App|Router|Api|API|Server|Routes?|Routing)$/;

const METHOD_RX = /\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|options|head|all|route)\s*\(\s*(['"])(\/[^'"\n]*)\3/g;
const CREATE_ROUTE_RX = /\bcreateRoute\s*\(\s*\{/g;

function braceBody(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

const METHOD_KEY = /\bmethod\s*:\s*(['"])(get|post|put|patch|delete|options|head)\1/;
const PATH_KEY = /\bpath\s*:\s*(['"])(\/[^'"\n]*)\1/;

export function parseEndpoints(code: string, lineOf: (o: number) => number): EndpointRef[] {
  const out = new Map<string, EndpointRef>();
  const add = (method: string, path: string, offset: number, via: string): void => {
    const line = lineOf(offset);
    out.set(`${method} ${path}@${line}`, { method: method.toUpperCase(), path, line, via });
  };
  const inString = stringMask(code);
  METHOD_RX.lastIndex = 0;
  for (let m = METHOD_RX.exec(code); m; m = METHOD_RX.exec(code)) {
    if (inString[m.index]) continue;
    if (ROUTER_NAME.test(m[1] ?? '')) add(m[2] ?? '', m[4] ?? '', m.index, m[1] ?? '');
  }
  CREATE_ROUTE_RX.lastIndex = 0;
  for (let m = CREATE_ROUTE_RX.exec(code); m; m = CREATE_ROUTE_RX.exec(code)) {
    if (inString[m.index]) continue;
    const body = braceBody(code, m.index + m[0].length - 1);
    const meth = METHOD_KEY.exec(body);
    const path = PATH_KEY.exec(body);
    if (meth && path) add(meth[2] ?? '', path[2] ?? '', m.index, 'createRoute');
  }
  return [...out.values()].toSorted((a, b) => a.line - b.line || cmp(a.path, b.path));
}

export function analyzeSource(text: string): SourceInfo {
  const { code, loc } = strip(text);
  const lineOf = lineIndex(text);
  return { loc, imports: parseImports(code, lineOf), exports: parseExports(code, lineOf), endpoints: parseEndpoints(code, lineOf) };
}
