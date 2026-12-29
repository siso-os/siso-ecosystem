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
/** Numbers, big ones too, and what operators make of them. A pattern has no digits left here: the lexer blanks what is in it. */
const NUMBER = /^(?=.*\d)(?:(?<![\w.])(?:0[xob][\da-f_]+|\d[\d_]*(?:\.\d+)?(?:e[-+]?\d+)?|\.\d+)n?(?![\w.])|<<|>>>?|&(?!&)|\|(?!\|)|[-+*/%^~()\s])+$/i;
/** Values with nothing in them to change: numbers, plain strings, booleans, patterns without a cursor, functions, frozen objects. */
const FIXED = new RegExp([
  /^(?:Number|Math)\s*\.\s*[A-Z][A-Z\d_]*[ \t]*(?:\n(?!\s*[-+*/%&|^?<>=.,([])|$)/,
  /^`[^`]*`$/,
  new RegExp(/^(?:[-+]?[\d.][\w.]*(?:\s*[-+*/]\s*[\d.][\w.]*)*|(['"`])\s*\1|true|false|null|undefined|\/\s*\/[dimsuv]*)/.source
    + /[ \t]*(?:as\s+[\w$.]+[ \t]*)?(?:\n(?!\s*[-+*/%&|^?<>=.,([])|$)/.source),
  /^(?:Symbol|String|Number|BigInt)\s*\([^()]*\)[ \t]*(?:as\s+[\w$.]+[ \t]*)?(?:\n(?!\s*[-+*/%&|^?<>=.,([])|$)/,
  /^(?:async\s*)?(?:function\b|(?:<[^()]*>\s*)?\([^()]*\)\s*(?::[^=]*)?=>|[\w$]+\s*=>)/,
  /^Object\s*\.\s*freeze\s*\(/,
].map((r) => r.source).join('|'));
/** A value that is a function or just another name, and so runs nothing until somebody calls it. */
const MAKER = /^(?:[A-Za-z_$][\w$]*\s*$|(?:async\s*)?(?:function\b|(?:<[^()]*>\s*)?\([^()]*\)\s*(?::[^=]*)?=>|[\w$]+\s*=>))/;
/** Where a top-level declaration ends, and where its next name starts. */
const END = /;|\n(?=(?:export|const|let|var|function|async|class|abstract|interface|type|enum|import)\b|[\w$]+\s*[(.=])/;
const NEXT = /,\s*([\w$]+)(?=\s*(?::[^=]*)?=(?![=>]))/g;
const READS = /^\s*\??\.\s*(?:has|includes|size|length|join|test|indexOf|startsWith|endsWith)\b/;

/** A name on its own, not a member of something. The dots of `...name` are no member's. */
const ALONE = '(?<![\\w$])(?<!(?<!\\.\\.)\\.)';
/** A write through a name: name.a[0] = x, name.list.push(x), delete name.a, Object.assign(name, x). */
const CHANGES = new RegExp(`${ALONE}([\\w$]+)(?:(?:\\s*!?\\.\\s*[\\w$]+|\\s*\\[[^\\]]+\\])+\\s*${ASSIGN}`
  + '|(?:\\s*\\.\\s*[\\w$]+)*?\\s*\\.\\s*(?:set|add|delete|clear|push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)\\s*\\()'
  + `|\\bdelete\\s+([\\w$]+)|\\b${REFLECTS}([\\w$]+)`, 'g');
/** A list or a `new Set([...])` of plain strings and numbers: whoever reads it, or takes its members out, holds nothing of it. */
const ITEMS = /\[(?:\s*(?:(['"`])\s*\1|-?\d[\w.]*)\s*(?:,|(?=\])))*\s*\]/.source;
const PLAIN = new RegExp(`^(?:new\\s+Set\\s*(?:<[\\w\\s|]*>)?\\s*\\(\\s*${ITEMS}\\s*\\)|${ITEMS.replace('\\1', '\\2')})$`);
/** Text put together of quoted parts, or a list that is joined: no value that is a pattern itself, whose flags would come along. */
const TEXT = /^(?:(?:String\s*\.\s*raw\s*)?(['"`])[^?|&]*\1\s*(?:\+[^?|&]*)?|\[[^?|&]*\]\s*\.\s*join\s*\([^()]*\))\s*,?$/;
/** Whether `new RegExp(...)` makes a pattern without a cursor. /g and /y keep one between two calls. */
function stateless(raw: string, value: string): boolean {
  const open = /^new\s+RegExp\s*\(/.exec(value)?.[0].length;
  if (open === undefined || !value.endsWith(')')) return false;
  let depth = 1, comma = -1;
  for (let i = open; i < value.length - 1; i++) {
    if ('([{'.includes(value[i] ?? '')) depth++;
    else if (')]}'.includes(value[i] ?? '')) depth--;
    else if (value[i] === ',' && depth === 1 && value.slice(i + 1, -1).trim() !== '') comma = i;
    if (depth === 0) return false; // something follows the call
  }
  return comma < 0 ? TEXT.test(value.slice(open, -1).trim()) : /^(['"`])[dimsuv]*\1\s*,?$/.test(raw.slice(comma + 1, value.length - 1).trim());
}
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
/** Is each use of this name only a look at the set? `...name`, `of name` and `new Set(name)` take out its members, which are plain. */
function onlyLooksAt(code: string, name: string, skip = -1): boolean {
  return [...code.matchAll(new RegExp(`(?<![\\w$])${escaped(name)}(?![\\w$])`, 'g'))].every((u) => {
    const after = code.slice(u.index + name.length), before = code.slice(0, u.index);
    return u.index === skip || READS.test(after) || /\btypeof\s*$/.test(before)
      || (/^\s*[)\],]/.test(after) && /(?:(?<!\.)\.\.\.|\bof\s|\bnew\s+Set\s*\()\s*$/.test(before));
  });
}
/** A plain set that this module only reads and hands to its importers: what they do with it decides. */
const exportedSet = (code: string, name: string, at: number, end: number, eq: number): boolean =>
  code.slice(at + name.length, eq).trim() === '' && PLAIN.test(code.slice(eq + 1, end).trim()) && onlyLooksAt(code, name, at);
/** Whether the const `name` declared in code[at, end) holds an object that something here, or an importer, could change. */
function changeable(raw: string, code: string, name: string, at: number, end: number, eq: number, exported: boolean): boolean {
  const type = code.slice(at + name.length, eq), full = code.slice(eq + 1, end), value = full.trim();
  const from = eq + 1 + full.length - full.trimStart().length;
  if (NUMBER.test(value) || stateless(raw.slice(from, from + value.length), value)) return false;
  if (!exported && PLAIN.test(value) && onlyLooksAt(code, name, at)) return false;
  if (/^\s*:\s*(?:readonly\b|Readonly(?:Map|Set|Array)?<|(?:string|number|boolean|bigint|symbol)\s*$)/.test(type) || /\bas\s+const$/.test(value)) return false;
  if (FIXED.test(value) && !/\}\s*\([^()]*\)$/.test(value)) return false; // a function called on the spot may keep state
  const use = new RegExp(`${ALONE}${escaped(name)}(?![\\w$])`, 'g');
  return exported || [...code.matchAll(use)].some((u) => u.index !== at
    && !READS.test(code.slice(u.index + name.length)) && !/\btypeof\s*$/.test(code.slice(0, u.index)));
}
interface Declared { readonly kind: string; readonly exported: boolean; readonly name: string; readonly at: number; readonly end: number; readonly eq: number }
/** Every name that const, let and var give at the top level, with where its value stands. The name is empty where a value is unpacked. */
function declarations(code: string, top: string): Declared[] {
  const out: Declared[] = [];
  for (const m of top.matchAll(TOP)) {
    const name = m[3] ?? '', at = m.index + m[0].length - name.length, kind = m[2] ?? '', exported = m[1] !== undefined;
    const rest = top.slice(at), until = at + (END.exec(rest)?.index ?? rest.length);
    if (/^[[{]/.test(name)) { out.push({ kind, exported, name: '', at, end: until, eq: at }); continue; }
    const starts = [at, ...[...top.slice(at, until).matchAll(NEXT)].map((n) => at + n.index + n[0].length - (n[1] ?? '').length)];
    for (const [i, start] of starts.entries()) {
      const next = starts[i + 1], end = next === undefined ? until : top.lastIndexOf(',', next);
      out.push({ kind, exported, name: /^[\w$]+/.exec(code.slice(start))?.[0] ?? '', at: start, end, eq: start + top.slice(start).search(/=(?![=>])/) });
      if (kind !== 'const') break;
    }
  }
  return out;
}
/** What a module only makes while it loads, by the name it gets: functions, classes, types. Text that does not end as one is not taken for one. */
const MAKES: readonly RegExp[] = [
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]*)[^;(){}]*\([^()]*\)\s*(?::[^;{}]*(?:\{\s*\}[^;(){}]*)?)?\{\s*\}\s*$/,
  /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([\w$]+)[^;(){}]*\{\s*\}\s*$/,
  /^(?:export\s+)?(?:declare\s+)?interface\s+([\w$]+)[^;(){}]*\{\s*\}\s*$/,
];
/** Where one of these starts, and what an import or export says before its path. */
const MADE = /(?<=^|[\n;}])[ \t]*(?=(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function|class|interface)\b)/g;
const CLAUSE = /(?<=^|[\n;])[ \t]*(?:import\b[^;'"`()]*?(?:\bfrom\b|(?=['"]))|export\s*(?:type\s*)?\{[^{}]*\})/g;
/** The code that runs as this module loads, all else blank: its statements and values, and each function and class that these name. */
function loadCode(code: string): string {
  const top = topLevel(code), made: { readonly name: string; readonly at: number; readonly end: number }[] = [];
  for (const m of top.matchAll(MADE)) {
    const at = m.index + m[0].length, end = at + (/\}[ \t]*(?=\n|$)/.exec(top.slice(at))?.index ?? -1) + 1, text = top.slice(at, end);
    const name = MAKES.map((made_) => made_.exec(text)?.[1]).find((x) => x !== undefined);
    // Static parts and computed names of a class are worked out when it is made.
    if (end > at && name !== undefined && !(/\bclass\s/.test(text) && /\bstatic\b|\[[^\]\n]*\(/.test(code.slice(at, end)))) made.push({ name, at, end });
  }
  for (const { kind, name, at, end, eq } of declarations(code, top)) {
    const value = code.slice(eq + 1, end), stop = eq + 1 + (/\n(?=[^\s})\]])/.exec(top.slice(eq + 1, end))?.index ?? value.length);
    if (kind === 'const' && name !== '' && MAKER.test(value.trimStart()) && !/\}\s*\)?\s*\([^()]*\)\s*$/.test(value)) made.push({ name, at, end: stop });
  }
  const text = code.split(''); // by place, as every other position here: an emoji takes two
  const blank = (at: number, end: number): void => { for (let i = at; i < end; i++) if (text[i] !== '\n') text[i] = ' '; };
  for (const m of code.matchAll(CLAUSE)) blank(m.index, m.index + m[0].length);
  for (const { at, end } of made) blank(at, end);
  let left = made;
  for (let found = true; found;) {
    const now = new Set(text.join('').match(/[\w$]+/g)), named = left.filter(({ name }) => name !== '' && now.has(name));
    found = named.length > 0;
    for (const { at, end } of named) for (let i = at; i < end; i++) text[i] = code[i] ?? ' ';
    left = left.filter((one) => !named.includes(one));
  }
  return text.join('');
}
const holds = (name: string): string => `keeps an object in ${name} that a test could change`;
/** Module state a second test file would see: a rebindable name, or an object some use could change. */
function stateReasons(raw: string, code: string, own: boolean, sets: Map<string, number>): [number, string][] {
  const out: [number, string][] = [];
  const top = topLevel(code);
  for (const d of own ? [] : declarations(code, top)) {
    if (d.kind !== 'const') out.push([d.at, `keeps module state in ${d.kind} ${d.name}`]);
    else if (d.name === '') out.push([d.at, 'unpacks a module value it cannot follow']);
    else if (d.exported && exportedSet(code, d.name, d.at, d.end, d.eq)) sets.set(d.name, d.at);
    else if (changeable(raw, code, d.name, d.at, d.end, d.eq, d.exported)) out.push([d.at, holds(d.name)]);
  }
  out.push(...changesIn(raw, code, code, own));
  return out;
}
/** What `text`, some or all of this code, changes of the module's own things and of what it imports. */
function changesIn(raw: string, code: string, text: string, own: boolean): [number, string][] {
  const out: [number, string][] = [], top = topLevel(code);
  const imported = importsOf(raw, code).flatMap((i) => i.names.map(([, local]) => local));
  // A test file's own names are its own: no other test file may import it (scanPurity).
  const watched = new Set([...imported, ...(own ? [] : [...top.matchAll(/\b(?:function\s*\*?|class|const)\s+([\w$]+)/g)].map((m) => m[1] ?? ''))]);
  for (const m of text.matchAll(CHANGES)) {
    const name = m[1] ?? m[2] ?? m[3] ?? '';
    if (watched.has(name)) out.push([m.index, `changes ${name}`]);
  }
  return out;
}
const RUNS = /(?:(?<![\s\S])|;|(?<![=>+*/&|?:,<-]\s*)\n)\s*(?:await\s+)?[\w$]+(?:\s*\.\s*[\w$]+)*\s*\(/;
/** How much of a file can run: all of it, all but for the objects it keeps (something calls it while it loads), or just what loading runs. */
type Reach = 'whole' | 'called' | 'loaded';
interface Scan {
  readonly reasons: readonly string[];
  readonly sets: ReadonlyMap<string, number>;
  /** What loading it uses of other files. */
  readonly calls: readonly Import[];
}
function scanFile(file: string, raw: string, { code }: Lexed, reach: Reach): Scan {
  const out: [number, string][] = [], sets = new Map<string, number>();
  // `Reflect.get(globalThis, 'X')` is X, and is judged as that name is.
  const named = code.replace(/\bReflect\s*\.\s*get\(\s*globalThis\s*,\s*(['"])[ ]*\1\s*\)/g, (all, _quote, at: number) => {
    const name = /(['"])([\w$]+)\1\s*\)$/.exec(raw.slice(at, at + all.length))?.[2];
    return name === undefined ? all : name.padEnd(all.length);
  });
  const text = reach === 'loaded' ? loadCode(named) : named;
  const find = (rx: RegExp, what: string, where: string): void => {
    const at = new RegExp(rx.source, `${rx.flags}m`).exec(where)?.index;
    if (at !== undefined) out.push([at, what]);
  };
  for (const [rx, what] of HAZARDS) find(rx, what, text);
  if (reach !== 'whole') find(RUNS, 'runs code while it loads', topLevel(code));
  const used = new Set(text.match(/[\w$]+/g));
  const calls: Import[] = [];
  for (const i of importsOf(raw, code)) {
    // A name that is only passed on is used by whoever asks for it, and then that is what is scanned.
    const names = reach === 'loaded' ? i.names.filter(([, local]) => used.has(local)) : i.names;
    if (names.length > 0 && i.spec.startsWith('.')) calls.push({ ...i, names });
    const why = importReason({ ...i, names });
    if (why && (reach !== 'loaded' || names.length > 0 || !BUILTINS.has(i.spec.replace(/^node:/, '')))) out.push([i.at, why]);
  }
  if (reach === 'whole') out.push(...stateReasons(raw, code, TEST.test(file), sets));
  else out.push(...changesIn(raw, code, text, true)); // what it keeps itself is seen by those who take something from it, and told there
  return { reasons: out.toSorted((a, b) => a[0] - b[0]).map(([at, why]) => `${file}:${lineOf(raw, at)} ${why}`), sets, calls };
}

/** What a file that loads an exported set does with it: whether it holds a whole module, from which it could take the set unseen, and its other code. */
function usesOf(raw: string, code: string): { readonly wholes: boolean; readonly rest: string } {
  const wholes = importsOf(raw, code).some(({ names, spec, at }) => spec.startsWith('.')
    && names.some(([imported, local]) => imported === '*' && (local !== '*' || !/\bexport\s*\*\s*from\s*$/.test(code.slice(0, at)))));
  // In a clause a name is only passed on, unless it gets another one.
  const rest = code.replace(/\b(?:import|export)\s*(?:type\s*)?\{([^{}]*)\}/g, (all, list: string) => (/\sas\s/.test(list) ? all : ''));
  return { wholes, rest };
}

/** Sorts test files into proven pure and not, each reason naming a file and line. `graph` is makeGraph(root). */
export function scanPurity(graph: Graph, files: readonly string[]): Purity[] {
  const memo = new Map<string, Scan>(), uses = new Map<string, ReturnType<typeof usesOf>>();
  const usedIn = (f: string): ReturnType<typeof usesOf> => {
    const hit = uses.get(f) ?? usesOf(graph.text(f), graph.lex?.(f).code ?? graph.text(f));
    uses.set(f, hit);
    return hit;
  };
  const none = { sets: new Map<string, number>(), calls: [] };
  const scan = (f: string, reach: Reach): Scan => {
    const key = `${reach} ${f}`;
    let hit = memo.get(key);
    if (hit === undefined) {
      const lexed = graph.lex?.(f);
      hit = !CODE.test(f) ? { ...none, reasons: [] } : graph.text(f) === '' ? { ...none, reasons: [`${f} is empty or unreadable`] }
        : lexed ? scanFile(f, graph.text(f), lexed, reach) : { ...none, reasons: [`${f} cannot be read as code`] };
      memo.set(key, hit);
    }
    return hit;
  };
  return files.map((file) => {
    const closure = graph.closure(file), whole = graph.taken?.(file) ?? new Set(closure.reachable);
    // A module the test takes nothing from still runs as it loads, and that may call into what it imports.
    const called = new Set<string>();
    for (const f of closure.files) {
      if (whole.has(f)) continue;
      for (const { spec, names } of scan(f, 'loaded').calls) {
        for (const g of graph.taken?.(f, { spec, names: names.map(([imported]) => imported) }) ?? closure.files) if (g !== f) called.add(g);
      }
    }
    const reasons = new Set([...(/@isolated\b/.test(graph.text(file)) ? [`${file} is marked @isolated`] : []),
      ...closure.unresolved.map((s) => `${file} loads ${s}, which does not resolve`)]);
    for (const f of closure.files) {
      if (f !== file && TEST.test(f)) reasons.add(`${file} loads another test file, ${f}`);
      const { reasons: found, sets } = scan(f, whole.has(f) ? 'whole' : called.has(f) ? 'called' : 'loaded');
      for (const why of found) reasons.add(why);
      for (const [name, at] of sets) {
        const looked = closure.files.every((g) => !CODE.test(g) || (!usedIn(g).wholes && (g === f || onlyLooksAt(usedIn(g).rest, name))));
        if (!looked) reasons.add(`${f}:${lineOf(graph.text(f), at)} ${holds(name)}`);
      }
    }
    return { file, pure: reasons.size === 0, reasons: [...reasons] };
  });
}
