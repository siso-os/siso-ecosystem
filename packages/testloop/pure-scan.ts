// Which test files may share one process: a static scan of everything a file loads, line by line, that fails closed.
// It trusts types that say `readonly` or `as const`. A reason only costs the file its seat in a batch, never a verdict.
import { builtinModules } from 'node:module';
import type { Graph } from './graph.ts';

export interface Purity { readonly file: string; readonly pure: boolean; readonly reasons: readonly string[] }
type Lexed = ReturnType<NonNullable<Graph['lex']>>;
interface Import { readonly names: readonly (readonly [imported: string, local: string])[]; readonly spec: string; readonly at: number }

const CODE = /\.[cm]?[jt]sx?$/, TEST = /\.test\.[cm]?[jt]sx?$/;
const words = (s: string): ReadonlySet<string> => new Set(s.split(' '));
const BUILTINS: ReadonlySet<string> = new Set(builtinModules);
const SAFE_BUILTINS = words('assert assert/strict buffer events os path path/posix path/win32 querystring string_decoder url util');
/** Builtins that are safe only for the names listed. */
const SAFE_NAMES: Readonly<Record<string, ReadonlySet<string>>> = {
  test: words('default test it describe suite'),
  crypto: words('createHash createHmac hash timingSafeEqual getHashes'),
  fs: words('readFileSync existsSync statSync lstatSync readdirSync realpathSync accessSync constants'),
  'fs/promises': words('readFile stat lstat readdir realpath access constants'),
};
const GLOBALS = 'Array|ArrayBuffer|Boolean|console|crypto|Date|Error|Function|Intl|Iterator|JSON|Map'
  + '|Math|Number|Object|performance|Promise|Proxy|Reflect|RegExp|Set|String|Symbol|TypeError|URL|WeakMap|WeakSet';
const ASSIGN = '(?:(?:[-+*/%&|^]|\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?)?=(?![=>])|\\+\\+|--)';
const REFLECTS = '(?:Object|Reflect)\\s*\\.\\s*(?:assign|defineProperty|defineProperties|setPrototypeOf|deleteProperty|set)\\s*\\(\\s*';
const HAZARDS: readonly (readonly [RegExp, string])[] = [
  [/\bprocess\b(?!\s*:)(?!\s*\??\.\s*(?:platform|arch|version|versions|pid|cwd|hrtime|uptime|execPath|release|features|env)\b)/, 'uses process'],
  [new RegExp(`\\bprocess\\s*\\.\\s*env\\s*(?:\\.\\s*[\\w$]+|\\[[^\\]]*\\])\\s*${ASSIGN}`
    + `|\\bdelete\\s+process\\b|(?:\\+\\+|--)\\s*process\\b`), 'writes process.env'],
  [/(?<!\.\.\.)\bprocess\s*\.\s*env\b(?!\s*(?:\?\.\s*)?[.[])/, 'hands out process.env'],
  [/\bglobalThis\b|\bglobal\s*[.[]|\beval\s*\(|\bFunction\s*\(/, 'reaches the global object'],
  [new RegExp(`(?<![\\w$.])(?:${GLOBALS})(?:\\s*\\.\\s*[\\w$]+|\\s*\\[[^\\]]+\\])+\\s*${ASSIGN}`), 'replaces a builtin'],
  [new RegExp(`\\b${REFLECTS}(?:${GLOBALS})\\b|\\.\\s*prototype\\b|\\b__proto__\\b`), 'edits a builtin'],
  [/[(,=:]\s*(?:Math|JSON|Reflect|console|Intl|crypto|performance)\s*[,;)}\n]/, 'hands out a builtin'],
  [/(?<![\w$.])(?:setTimeout|setInterval|setImmediate|queueMicrotask)\b/, 'starts timers'],
  [/\bMath\s*\.\s*random\b|\bDate\s*\.\s*now\b|\bnew\s+Date\s*(?:\(\s*\)|(?!\s*\())/, 'is not deterministic'],
  [/\bperformance\s*\.\s*now\b|\brandomUUID\b|\bgetRandomValues\b/, 'is not deterministic'],
  [/(?<![\w$.])(?:fetch|WebSocket|EventSource|Worker|BroadcastChannel|MessageChannel|localStorage|sessionStorage)\b(?!\s*:)/, 'uses global I/O'],
  [/(?<![\w$.])(?:require|createRequire)\b|\bimport\s*\(\s*(?!['"])/, 'loads modules it computes'],
  [/(?<![\w$])mock\s*\.|\b(?:test|it)\s*\.\s*(?:before|after|beforeEach|afterEach|mock|only)\b|\bonly\s*:/, 'uses mocks, root hooks or only'],
  [/\bexport\s+default\s+(?!(?:async\s+)?function\b|(?:abstract\s+)?class\b)|\bnamespace\s+[\w$.]+\s*\{/, 'exports a value it cannot follow'],
  [/^\s*(?:(?:public|private|protected|override)\s+)*static\s+(?!readonly\b)(?:#?[\w$]+)\s*(?::[^=(]*)?(?:=(?![=>])|;)/, 'has a mutable static field'],
];
const IMPORT = /(?:^|[\n;])\s*(import|export)\b(?!\s+type\b)([^;'"`()]*?)(?:\bfrom\s*)?(['"])/g;
const DYNAMIC = /\bimport\s*\(\s*(['"])/g;
const TOP = /(?:^|[\n;])[ \t]*(export\s+)?(const|let|var)\s+(?!enum\b)([\w$]+|[[{])/g;
/** Values with nothing in them to change: numbers, plain strings, booleans, patterns without a cursor, functions, frozen objects. */
const FIXED = new RegExp([
  /^`[^`]*`$/,
  /^(?:[-+]?[\d.][\w.]*(?:\s*[-+*/]\s*[\d.][\w.]*)*|(['"`])\s*\1|true|false|null|undefined|\/\s*\/[dimsuv]*)\s*(?:as\s+[\w$.]+\s*)?(?:\n|$)/,
  /^(?:Symbol|String|Number|BigInt)\s*\([^()]*\)\s*(?:as\s+[\w$.]+\s*)?(?:\n|$)/,
  /^(?:async\s*)?(?:function\b|(?:<[^()]*>\s*)?\([^()]*\)\s*(?::[^=]*)?=>|[\w$]+\s*=>)/,
  /^Object\s*\.\s*freeze\s*\(/,
].map((r) => r.source).join('|'));
/** Where a top-level declaration ends, and where its next name starts. */
const END = /;|\n(?=(?:export|const|let|var|function|async|class|abstract|interface|type|enum|import)\b|[\w$]+\s*[(.=])/;
const NEXT = /,\s*([\w$]+)(?=\s*(?::[^=]*)?=(?![=>]))/g;
const READS = /^\s*\??\.\s*(?:has|includes|size|length|join|test|indexOf|startsWith|endsWith)\b/;

/** A write through a name: name.a[0] = x, name.list.push(x), delete name.a, Object.assign(name, x). */
const CHANGES = new RegExp(`(?<![\\w$.])([\\w$]+)(?:(?:\\s*!?\\.\\s*[\\w$]+|\\s*\\[[^\\]]+\\])+\\s*${ASSIGN}`
  + '|(?:\\s*\\.\\s*[\\w$]+)*?\\s*\\.\\s*(?:set|add|delete|clear|push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)\\s*\\()'
  + `|\\bdelete\\s+([\\w$]+)|\\b${REFLECTS}([\\w$]+)`, 'g');
const lineOf = (text: string, at: number): number => text.slice(0, at).split('\n').length;
const escaped = (name: string): string => name.replaceAll('$', '\\$');

/** The code with everything inside braces, brackets and parentheses blanked: what a module declares for itself. */
function topLevel(code: string): string {
  let depth = 0;
  return code.replace(/[^\n]/g, (c) => {
    if ('{[('.includes(c)) return depth++ === 0 ? c : ' ';
    if ('}])'.includes(c)) return --depth === 0 ? c : ' ';
    return depth === 0 ? c : ' ';
  });
}
function importsOf(raw: string, code: string): Import[] {
  const out: Import[] = [];
  const spec = (open: number, quote: string): string => raw.slice(open + 1, raw.indexOf(quote, open + 1));
  for (const m of code.matchAll(IMPORT)) {
    const clause = (m[2] ?? '').trim(), names: [string, string][] = [];
    // `export const x = '...'` reaches a quote too; only a clause of names, a star or nothing is an import.
    if (m[1] === 'export' ? !/^(?:\{[^{}]*\}|\*(?:\s*as\s+[\w$]+)?)$/.test(clause) : clause !== '' && !/^[\w$\s,*{}]+$/.test(clause)) continue;
    const list = /\{([^}]*)\}/.exec(clause)?.[1] ?? '';
    for (const part of list.split(',')) {
      const n = /^\s*(?!type\s+[\w$])([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
      if (n?.[1]) names.push([n[1], n[2] ?? n[1]]);
    }
    const star = /\*\s*(?:as\s+([\w$]+))?/.exec(clause), whole = /^([\w$]+)/.exec(clause)?.[1];
    if (star) names.push(['*', star[1] ?? '*']);
    if (whole) names.push(['default', whole]);
    const open = m.index + m[0].length - 1;
    out.push({ names, spec: spec(open, m[3] ?? ''), at: open });
  }
  for (const m of code.matchAll(DYNAMIC)) {
    const open = m.index + m[0].length - 1;
    out.push({ names: [['*', '*']], spec: spec(open, m[1] ?? ''), at: open });
  }
  return out;
}
function importReason({ names, spec }: Import): string | null {
  if (spec.startsWith('.')) return null; // the graph follows these, and reports the ones it cannot resolve
  const name = spec.replace(/^node:/, ''), safe = SAFE_NAMES[name];
  if (SAFE_BUILTINS.has(name)) return null;
  if (safe === undefined) return `imports ${spec}, which it cannot follow`;
  const bad = names.find(([imported]) => !safe.has(imported));
  return bad ? `imports ${bad[0]} from ${spec}` : null;
}
/** Whether the const `name` declared in code[at, end) holds an object that something here, or an importer, could change. */
function changeable(code: string, name: string, at: number, end: number, eq: number, exported: boolean): boolean {
  const type = code.slice(at + name.length, eq), value = code.slice(eq + 1, end).trim();
  if (/^\s*:\s*(?:readonly\b|Readonly(?:Map|Set|Array)?<|(?:string|number|boolean|bigint|symbol)\s*$)/.test(type) || /\bas\s+const$/.test(value)) return false;
  if (FIXED.test(value) && !/\}\s*\([^()]*\)$/.test(value)) return false; // a function called on the spot may keep state
  const use = new RegExp(`(?<![\\w$.])${escaped(name)}(?![\\w$])`, 'g');
  return exported || [...code.matchAll(use)].some((u) => u.index !== at
    && !READS.test(code.slice(u.index + name.length)) && !/\btypeof\s*$/.test(code.slice(0, u.index)));
}
/** Module state a second test file would see: a rebindable name, or an object some use could change. */
function stateReasons(raw: string, code: string, own: boolean): [number, string][] {
  const out: [number, string][] = [];
  const top = topLevel(code);
  for (const m of own ? [] : top.matchAll(TOP)) {
    const name = m[3] ?? '', at = m.index + m[0].length - name.length;
    if (m[2] !== 'const') { out.push([at, `keeps module state in ${m[2] ?? ''} ${name}`]); continue; }
    if (/^[[{]/.test(name)) { out.push([at, 'unpacks a module value it cannot follow']); continue; }
    const rest = top.slice(at), until = at + (END.exec(rest)?.index ?? rest.length);
    const starts = [at, ...[...top.slice(at, until).matchAll(NEXT)].map((n) => at + n.index + n[0].length - (n[1] ?? '').length)];
    for (const [i, start] of starts.entries()) {
      const local = /^[\w$]+/.exec(top.slice(start))?.[0] ?? '', next = starts[i + 1];
      const stop = next === undefined ? until : top.lastIndexOf(',', next);
      const eq = start + top.slice(start).search(/=(?![=>])/);
      if (changeable(code, local, start, stop, eq, m[1] !== undefined)) out.push([start, `keeps an object in ${local} that a test could change`]);
    }
  }
  const imported = importsOf(raw, code).flatMap((i) => i.names.map(([, local]) => local));
  // A test file's own names are its own: no other test file may import it (scanPurity).
  const watched = new Set([...imported, ...(own ? [] : [...top.matchAll(/\b(?:function\s*\*?|class|const)\s+([\w$]+)/g)].map((m) => m[1] ?? ''))]);
  for (const m of code.matchAll(CHANGES)) {
    const name = m[1] ?? m[2] ?? m[3] ?? '';
    if (watched.has(name)) out.push([m.index, `changes ${name}`]);
  }
  return out;
}
const RUNS = /(?:(?<![\s\S])|;|(?<![=>+*/&|?:,<-]\s*)\n)\s*(?:await\s+)?[\w$]+(?:\s*\.\s*[\w$]+)*\s*\(/;
/** `reached` is false for a module a barrel loads though the test takes nothing from it: only its top level runs. */
function scanFile(file: string, raw: string, { code }: Lexed, reached: boolean): string[] {
  const out: [number, string][] = [], text = reached ? code : topLevel(code);
  for (const [rx, what] of reached ? HAZARDS : [...HAZARDS, [RUNS, 'runs code while it loads'] as const]) {
    const at = new RegExp(rx.source, `${rx.flags}m`).exec(text)?.index;
    if (at !== undefined) out.push([at, what]);
  }
  for (const i of importsOf(raw, code)) {
    const why = importReason(reached ? i : { ...i, names: [] });
    if (why && (reached || !BUILTINS.has(i.spec.replace(/^node:/, '')))) out.push([i.at, why]);
  }
  if (reached) out.push(...stateReasons(raw, code, TEST.test(file)));
  return out.toSorted((a, b) => a[0] - b[0]).map(([at, why]) => `${file}:${lineOf(raw, at)} ${why}`);
}

/** Sorts test files into proven pure and not, each reason naming a file and line. `graph` is makeGraph(root). */
export function scanPurity(graph: Graph, files: readonly string[]): Purity[] {
  const memo = new Map<string, readonly string[]>();
  const reasonsFor = (f: string, reached: boolean): readonly string[] => {
    const key = `${String(reached)} ${f}`;
    let hit = memo.get(key);
    if (hit === undefined) {
      const lexed = graph.lex?.(f);
      hit = !CODE.test(f) ? [] : graph.text(f) === '' ? [`${f} is empty or unreadable`]
        : lexed ? scanFile(f, graph.text(f), lexed, reached) : [`${f} cannot be read as code`];
      memo.set(key, hit);
    }
    return hit;
  };
  return files.map((file) => {
    const closure = graph.closure(file), reachable = new Set(closure.reachable);
    const reasons = new Set([...(/@isolated\b/.test(graph.text(file)) ? [`${file} is marked @isolated`] : []),
      ...closure.unresolved.map((s) => `${file} loads ${s}, which does not resolve`)]);
    for (const f of closure.files) {
      if (f !== file && TEST.test(f)) reasons.add(`${file} loads another test file, ${f}`);
      for (const why of reasonsFor(f, reachable.has(f))) reasons.add(why);
    }
    return { file, pure: reasons.size === 0, reasons: [...reasons] };
  });
}
