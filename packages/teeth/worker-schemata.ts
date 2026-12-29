// Mutation testing in warm worker threads. One instrumented copy of the target holds every mutant behind a switch
// (`globalThis.__SISO_MUTANT_ID === k ? (mutated) : (original)`), a small pool imports the project from memory once per
// mutant, and a loop counter ends a mutant that never stops without waiting for the wall clock.
//
// The rule: a worker gives a verdict only when a fresh `node --test` process would give the same one. Everything it is
// not sure of (an unusual test API, a load failure, a stray rejection, a dirty global) has no verdict here, and the
// caller runs that mutant in a process of its own. So this file can only make a gate faster, never greener.
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { availableParallelism } from 'node:os';
import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import type TS from 'typescript';
import { field, parseJson } from '../contract/contract.api.ts';

export interface Mutant {
  readonly id: string;
  /** UTF-16 offset in the original target. Each edit is applied independently. */
  readonly offset: number;
  readonly from: string;
  readonly to: string;
}

type Compiler = typeof TS;
interface Insertion { readonly at: number; readonly text: string; readonly rank: number }

export interface CompiledSchemata {
  /** The target with every placed mutant behind its switch. TypeScript in, TypeScript out. */
  readonly source: string;
  /** The indexes, in the order given, of the mutants that `source` holds. */
  readonly placed: readonly number[];
  /** The mutants no expression could hold, each with a whole target text of its own. */
  readonly unplaced: ReadonlyMap<number, string>;
}

/** TypeScript is a devDependency, so an installed copy of this package may have none: then there is no fast mode. */
function loadCompiler(): Compiler | null {
  try {
    const ts: Compiler = createRequire(import.meta.url)('typescript');
    return ts;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

const isTypeScript = (file: string): boolean => /\.m?ts$/.test(file);
const parseCode = (ts: Compiler, file: string, text: string): TS.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, isTypeScript(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS);

/** The JavaScript a worker runs, or null when the text has no valid reading as erasable TypeScript. */
function toJavaScript(file: string, text: string): string | null {
  try {
    const stripped = stripTypeScriptTypes(text);
    return isTypeScript(file) ? stripped : text;
  } catch (error) {
    if (error instanceof Error) return null;
    throw error;
  }
}

function insert(text: string, insertions: readonly Insertion[], start = 0, end = text.length): string {
  let out = '', at = start;
  const inside = insertions.filter(item => item.at >= start && item.at <= end);
  for (const item of inside.toSorted((a, b) => a.at - b.at || a.rank - b.rank)) {
    out += text.slice(at, item.at) + item.text;
    at = item.at;
  }
  return out + text.slice(at, end);
}

// Insertions at one offset: close the inner switch, then a loop body, then open a loop body, then the outermost switch.
const CLOSE_SWITCH = 0, CLOSE_BODY = 1, OPEN_BODY = 2, OPEN_SWITCH = 3;
const TICK = 'globalThis.__SISO_TICK();';

/** Count every pass through every loop. The counter throws when a mutant goes over its budget. */
function loopTicks(ts: Compiler, source: TS.SourceFile): Insertion[] {
  const out: Insertion[] = [];
  const visit = (node: TS.Node): void => {
    if (ts.isIterationStatement(node, false)) {
      const body = node.statement, start = body.getStart(source);
      if (ts.isBlock(body)) out.push({ at: start + 1, text: TICK, rank: OPEN_BODY });
      else out.push({ at: start, text: `{${TICK}`, rank: OPEN_BODY }, { at: body.end, text: '}', rank: CLOSE_BODY });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function childrenOf(ts: Compiler, node: TS.Node): TS.Node[] {
  const out: TS.Node[] = [];
  ts.forEachChild(node, child => { out.push(child); });
  return out;
}

/** A function or class on its own takes its name from where it stands, and a switch would take that name away. */
function bareFunction(ts: Compiler, node: TS.Expression): boolean {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)
    || ts.isNonNullExpression(inner)) inner = inner.expression;
  return ts.isArrowFunction(inner) || ts.isFunctionExpression(inner) || ts.isClassExpression(inner);
}

function assignmentOperator(ts: Compiler, kind: TS.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

/** `[a, b] = pair` and `for ([a] of pairs)`: what looks like a value there is a place to write to. */
function insidePattern(ts: Compiler, node: TS.Node): boolean {
  for (let child = node; child.parent !== undefined && !ts.isStatement(child); child = child.parent) {
    const parent = child.parent;
    const pattern = ts.isArrayLiteralExpression(child) || ts.isObjectLiteralExpression(child);
    if (pattern && ts.isBinaryExpression(parent) && parent.left === child && assignmentOperator(ts, parent.operatorToken.kind)) return true;
    if (pattern && (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === child) return true;
  }
  return false;
}

/** The places where any expression in parentheses means what the bare one meant. Anything not named here is refused. */
function valueSlot(ts: Compiler, node: TS.Expression): boolean {
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isPropertyDeclaration(parent)
    || ts.isBindingElement(parent) || ts.isPropertyAssignment(parent)) return parent.initializer === node;
  if (ts.isReturnStatement(parent) || ts.isThrowStatement(parent) || ts.isIfStatement(parent) || ts.isWhileStatement(parent)
    || ts.isDoStatement(parent) || ts.isSwitchStatement(parent) || ts.isCaseClause(parent) || ts.isForOfStatement(parent)
    || ts.isForInStatement(parent) || ts.isExpressionStatement(parent) || ts.isParenthesizedExpression(parent)
    || ts.isTemplateSpan(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isAsExpression(parent)
    || ts.isSatisfiesExpression(parent) || ts.isAwaitExpression(parent) || ts.isYieldExpression(parent)
    || ts.isExportAssignment(parent)) return parent.expression === node;
  if (ts.isForStatement(parent)) return parent.condition === node || parent.incrementor === node;
  if (ts.isBinaryExpression(parent)) return parent.right === node || !assignmentOperator(ts, parent.operatorToken.kind);
  if (ts.isPrefixUnaryExpression(parent)) {
    return parent.operator !== ts.SyntaxKind.PlusPlusToken && parent.operator !== ts.SyntaxKind.MinusMinusToken;
  }
  if (ts.isConditionalExpression(parent) || ts.isArrayLiteralExpression(parent)) return true;
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.arguments?.includes(node) === true;
  if (ts.isArrowFunction(parent)) return parent.body === node;
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return true;
  if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
    return parent.expression === node && !ts.isOptionalChain(parent);
  }
  return false;
}

function switchable(ts: Compiler, source: TS.SourceFile, node: TS.Node): node is TS.Expression {
  if (!ts.isExpression(node) || ts.isPrivateIdentifier(node) || ts.isSpreadElement(node) || ts.isOmittedExpression(node)
    || node.kind === ts.SyntaxKind.SuperKeyword || bareFunction(ts, node) || !valueSlot(ts, node) || insidePattern(ts, node)) return false;
  // `a++` and then a line that opens with a bracket are two statements only because `a++(` is no code. `(…)(` would be.
  const after = source.text.slice(node.end).replace(/^(?:\s|\/\/.*|\/\*[\s\S]*?\*\/)+/, '');
  if (/^[([`]/.test(after)) return false;
  if (ts.isExpressionStatement(node.parent)) return !ts.isStringLiteralLike(node);
  const start = node.getStart(source);
  for (let up: TS.Node = node; up.parent !== undefined; up = up.parent) {
    // A `(` that opens a statement could be read as a call of the line before it.
    if (ts.isExpressionStatement(up.parent)) return up.parent.getStart(source) !== start;
    if (ts.isStatement(up.parent)) return true;
  }
  return true;
}

interface Edit { readonly offset: number; readonly end: number; readonly to: string }

/** The part of an edit that changes something, so that a whole edited line still lands on its one expression. */
function narrowed({ offset, from, to }: Mutant): Edit {
  let head = 0, tail = 0;
  while (head < from.length && head < to.length && from[head] === to[head]) head++;
  while (tail < from.length - head && tail < to.length - head && from.at(-1 - tail) === to.at(-1 - tail)) tail++;
  return { offset: offset + head, end: offset + from.length - tail, to: to.slice(head, to.length - tail) };
}

/** Whether swapping `node` alone gives exactly the program that the edited text is parsed to: every node above it and beside
 *  it has the same kind and stands in the same place. This is also what keeps `a && b` to `a || b` right beside another `||`. */
function sameAround(ts: Compiler, node: TS.Expression, mutated: TS.SourceFile, edit: Edit): boolean {
  const shift = edit.to.length - (edit.end - edit.offset);
  const path: TS.Node[] = [node];
  for (let up: TS.Node = node; up.parent !== undefined; up = up.parent) path.unshift(up.parent);
  let twin: TS.Node = mutated;
  for (const [depth, own] of path.entries()) {
    if (own === node) break;
    if (own.kind !== twin.kind) return false;
    const next = path[depth + 1], ours = childrenOf(ts, own), theirs = childrenOf(ts, twin);
    if (ours.length !== theirs.length) return false;
    let found: TS.Node | undefined, past = false;
    for (const [i, child] of ours.entries()) {
      const other = theirs[i];
      if (other === undefined) return false;
      const start = child.getStart() + (past ? shift : 0), end = child.end + (past || child === next ? shift : 0);
      if (other.getStart() !== start || other.end !== end || (child !== node && child.kind !== other.kind)) return false;
      if (child === next) { found = other; past = true; }
    }
    if (found === undefined) return false;
    twin = found;
  }
  return ts.isExpression(twin) && !ts.isSpreadElement(twin) && !ts.isOmittedExpression(twin) && !bareFunction(ts, twin)
    && !(ts.isExpressionStatement(node.parent) && ts.isStringLiteralLike(twin));
}

/** The expressions an edit lies in or touches, smallest first. */
function holders(ts: Compiler, source: TS.SourceFile, edit: Edit): TS.Expression[] {
  const out: TS.Expression[] = [];
  const visit = (node: TS.Node): void => {
    if (node.end < edit.end || node.getStart(source) > edit.offset) return;
    if (switchable(ts, source, node)) out.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  // A pattern that no longer compiles stops the whole file from loading, so an edited one gets a file of its own.
  if (out.some(ts.isRegularExpressionLiteral)) return [];
  const size = (node: TS.Node): number => node.end - node.getStart(source);
  return out.toSorted((a, b) => size(a) - size(b));
}

const mutatedText = (original: string, { offset, from, to }: Mutant): string =>
  original.slice(0, offset) + to + original.slice(offset + from.length);

/** Put as many mutants as can be into one text. Climbing from the smallest expression ends in one that can hold the edit
 *  exactly or in none, and then the mutant keeps a text of its own: placing is about speed, never about meaning. */
function compileWith(ts: Compiler, file: string, original: string, mutants: readonly Mutant[], share = true): CompiledSchemata {
  const source = parseCode(ts, file, original), insertions = loopTicks(ts, source);
  const placed: number[] = [], unplaced = new Map<number, string>();
  for (const [index, mutant] of mutants.entries()) {
    const text = mutatedText(original, mutant), edit = narrowed(mutant);
    const mutated = parseCode(ts, file, text), ticks = loopTicks(ts, mutated);
    const node = !share ? undefined : holders(ts, source, edit).find(candidate => sameAround(ts, candidate, mutated, edit));
    if (node === undefined) {
      unplaced.set(index, insert(text, ticks));
      continue;
    }
    const start = node.getStart(source), end = node.end;
    const swap = insert(text, ticks, start, end + text.length - original.length);
    const lead = ts.isExpressionStatement(node.parent) ? 'void ' : '';
    // Longer expressions open first. Equal ones nest in the order given, and all closing brackets are alike.
    insertions.push({ at: start, rank: OPEN_SWITCH + 1 - (end - start) / (original.length + 1),
      text: `${lead}(globalThis.__SISO_MUTANT_ID === ${index} ? (${swap}) : (` }, { at: end, text: '))', rank: CLOSE_SWITCH });
    placed.push(index);
  }
  return { source: insert(original, insertions), placed, unplaced };
}

/** Null when this machine has no TypeScript compiler to read the target with. */
export function compileSchemata(target: string, source: string, mutants: readonly Mutant[]): CompiledSchemata | null {
  const ts = loadCompiler();
  return ts === null ? null : compileWith(ts, target, source, mutants);
}

// --- which projects a worker can run
const PURE_BUILTINS: ReadonlySet<string> = new Set(['assert', 'assert/strict', 'util', 'path', 'url', 'buffer', 'events', 'crypto']);
// Names through which code reaches its process, the clock's callbacks, the network or its own source text.
const AMBIENT: ReadonlySet<string> = new Set(['process', 'globalThis', 'global', 'require', 'eval', 'Function', 'fetch', 'Intl', 'console',
  'setTimeout', 'setInterval', 'setImmediate', 'performance', 'navigator', 'localStorage', 'sessionStorage', 'WebAssembly', 'WebSocket',
  'EventSource', 'Worker', 'MessageChannel', 'BroadcastChannel', 'AbortSignal', 'Atomics', 'WeakRef', 'FinalizationRegistry', 'gc']);
const AMBIENT_MEMBERS = /^(?:toLocale\w*|captureStackTrace|prepareStackTrace|stackTraceLimit|parseArgs|getBuiltinModule|__SISO_\w+)$/;

interface Host { readonly utc: boolean; readonly english: boolean }
function hostOf(): Host {
  const { timeZone, locale } = new Intl.DateTimeFormat().resolvedOptions();
  return { utc: timeZone === 'UTC' || timeZone === 'Etc/UTC', english: locale === 'en-US' };
}

interface Scan { readonly reason: string | null; readonly imports: readonly string[]; readonly esm: boolean }

/** What a file imports, and the first thing in it that a worker might do otherwise than a process of its own. */
function scan(ts: Compiler, source: TS.SourceFile, host: Host): Scan {
  const imports: string[] = [];
  let reason: string | null = null;
  const refuse = (why: string): void => { reason ??= why; };
  const word = (node: TS.Identifier): void => {
    const name = node.text, parent = node.parent;
    const member = (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
    if ((AMBIENT.has(name) && !member) || AMBIENT_MEMBERS.test(name)) refuse(`uses ${name}`);
    if (name === 'stack' && (member || ts.isBindingElement(parent))) refuse('reads a stack');
    if (name === 'Date' && !host.utc) refuse('uses Date outside UTC');
    if (name === 'localeCompare' && !host.english) refuse('uses localeCompare in another locale');
  };
  const moduleName = (node: TS.ImportDeclaration | TS.ExportDeclaration): void => {
    const name = node.moduleSpecifier;
    if (name === undefined || !ts.isStringLiteral(name)) return;
    if (node.attributes !== undefined) refuse('imports with attributes');
    if (name.text === 'node:test' && (ts.isExportDeclaration(node) || (node.importClause?.namedBindings !== undefined
      && ts.isNamespaceImport(node.importClause.namedBindings)))) refuse('passes node:test on');
    imports.push(name.text);
  };
  const visit = (node: TS.Node): void => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) return;
      moduleName(node);
    } else if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) return;
      moduleName(node);
    } else if (ts.isImportEqualsDeclaration(node)) refuse('uses import =');
    else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) refuse('uses import.meta');
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) refuse('imports at run time');
    else if (ts.isIdentifier(node)) word(node);
    else if (ts.isStringLiteralLike(node) && AMBIENT_MEMBERS.test(node.text)) refuse(`names ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { reason, imports, esm: ts.isExternalModule(source) };
}

type Read = (path: string) => string | undefined;

/** Node reads a file as a module by its extension, its nearest package.json, or else its syntax. */
function isModule(file: string, esm: boolean, read: Read): string | null {
  if (!/\.m?[jt]s$/.test(file)) return 'is not a module Node runs as it is';
  if (/\.m[jt]s$/.test(file)) return null;
  const parts = posix.dirname(file).split('/');
  for (let depth = parts.length; depth >= 0; depth--) {
    const text = read(posix.join(...parts.slice(0, depth), 'package.json'));
    if (text !== undefined) return field(parseJson(text), 'type') === 'module' ? null : 'is not under a package of type module';
  }
  return esm ? null : 'has no import or export';
}

interface Project { readonly reason: string | null; readonly files: ReadonlyMap<string, TS.SourceFile>; readonly imports: ReadonlySet<string> }

function resolveProject(ts: Compiler, plan: SchemataPlan, host: Host): Project {
  const files = new Map<string, TS.SourceFile>(), queue = [plan.target, ...plan.tests];
  let imports: ReadonlySet<string> = new Set();
  const refuse = (reason: string): Project => ({ reason, files, imports });
  for (const file of queue) {
    if (files.has(file)) continue;
    const text = plan.read(file);
    if (text === undefined) return refuse(`${file} is not in the project`);
    const source = parseCode(ts, file, text), found = scan(ts, source, host);
    const why = isModule(file, found.esm, plan.read) ?? found.reason;
    if (why !== null) return refuse(`${file} ${why}`);
    files.set(file, source);
    if (file === plan.target) imports = new Set(found.imports);
    for (const name of found.imports) {
      if (name === 'node:test') continue;
      if (/^\.{1,2}\/[\w@./-]+$/.test(name)) queue.push(posix.join(posix.dirname(file), name));
      else if (!PURE_BUILTINS.has(name.replace(/^node:/, ''))) return refuse(`${file} imports ${name}`);
    }
  }
  return { reason: null, files, imports };
}

// --- the worker
export type SchemataVerdict = 'passed' | 'assertion' | 'error' | 'timeout';
interface Boot {
  readonly port: MessagePort; readonly signal: SharedArrayBuffer; readonly target: string;
  readonly modules: ReadonlyMap<string, string>; readonly groups: readonly (readonly string[])[];
}
interface Job { readonly index: number; readonly budget: number; readonly source: string | null }
/** `stale`: this worker may no longer be like a new one, so nothing else runs in it. */
interface Reply { readonly outcome: SchemataVerdict | 'unknown'; readonly why: string; readonly ticks: number; readonly stale: boolean }

/** Runs inside the worker, from its own source text: it may use nothing defined outside it. A text and not a file, so that it
 *  still works when this package is bundled. */
function workerMain(): void {
  const ROOT = 'file:///siso-schemata/', SHIM = 'node-test.mjs';
  const { workerData } = process.getBuiltinModule('node:worker_threads');
  const { registerHooks } = process.getBuiltinModule('node:module');
  const util = process.getBuiltinModule('node:util'), events = process.getBuiltinModule('node:events');
  const { port, signal, target, modules, groups }: Boot = workerData;
  const bell = new Int32Array(signal);
  type Thing = Readonly<Record<PropertyKey, unknown>>;
  type Body = (this: unknown, context: unknown) => unknown;

  let ownSource: string | null = null, epoch = 0;
  let ticks = 0, budget = 0, over = false;
  let unsure = '', phase: 'load' | 'describe' | 'run' | 'idle' = 'idle', registered: Body[] = [];
  const doubt = (why: string): void => { unsure ||= why; };
  process.on('unhandledRejection', () => { doubt('a rejection nobody handled'); });
  process.on('uncaughtException', () => { doubt('an exception outside every test'); });

  // The part of node:test whose meaning is plain. Any other use of it is noticed, and the run then has no verdict.
  const watched = (what: string) => ({
    get: (_: unknown, key: PropertyKey) => { doubt(`${what}.${String(key)}`); return undefined; },
    has: (_: unknown, key: PropertyKey) => { doubt(`${what}.${String(key)}`); return false; },
    set: (_: unknown, key: PropertyKey) => { doubt(`${what}.${String(key)}`); return true; },
    ownKeys: () => { doubt(`the keys of ${what}`); return []; },
  });
  const context = new Proxy<Thing>({}, watched('t')), registration = new Proxy<Thing>({}, watched('a registration'));
  const plainCall = (args: readonly unknown[]): Body | null => {
    const body = args[1];
    if (args.length === 2 && typeof args[0] === 'string' && typeof body === 'function' && body.length < 2) {
      return function (this: unknown, value: unknown) { return Reflect.apply(body, this, [value]); };
    }
    doubt('a test with options or a callback');
    return null;
  };
  const test = (...args: unknown[]): Thing => {
    const body = plainCall(args);
    if (phase !== 'load' && phase !== 'describe') doubt('a test inside a test');
    if (body) registered.push(body);
    return registration;
  };
  const describe = (...args: unknown[]): Thing => {
    const body = plainCall(args), before = registered.length;
    if (phase !== 'load') doubt('a describe that is not at the top');
    if (!body) return registration;
    phase = 'describe';
    try {
      const result = body.call(context, context);
      if (result !== undefined && result !== registration) doubt('a describe that returns something');
    } catch { doubt('a describe that throws'); }
    phase = 'load';
    if (registered.length === before) doubt('an empty describe');
    return registration;
  };
  const api = { test: new Proxy(test, { get: watched('test').get }), describe: new Proxy(describe, { get: watched('describe').get }) };
  const define = (name: string, value: unknown): void => {
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
  };
  define('__SISO_TEST', api);
  define('__SISO_MUTANT_ID', -1);
  define('__SISO_TICK', () => {
    if (++ticks <= budget) return;
    over = true;
    throw new Error('over the loop budget');
  });

  const shim = 'const { test, describe } = globalThis.__SISO_TEST; export { test, test as it, describe }; export default test;';
  registerHooks({
    resolve(specifier, from, next) {
      if (specifier.startsWith(ROOT)) return { url: specifier, format: 'module', shortCircuit: true };
      if (from.parentURL?.startsWith(ROOT) !== true) return next(specifier, from);
      if (specifier === 'node:test') return { url: `${ROOT}${SHIM}?e=${epoch}`, format: 'module', shortCircuit: true };
      if (!specifier.startsWith('.')) return next(specifier, from);
      const url = new URL(specifier, from.parentURL);
      return { url: `${url.origin === 'null' ? 'file://' : url.origin}${url.pathname}?e=${epoch}`, format: 'module', shortCircuit: true };
    },
    load(url, from, next) {
      if (!url.startsWith(ROOT)) return next(url, from);
      const file = url.slice(ROOT.length).replace(/\?.*$/, '');
      const source = file === SHIM ? shim : file === target && ownSource !== null ? ownSource : modules.get(file);
      if (source === undefined) throw new Error('no such module: ' + file);
      return { format: 'module', source, shortCircuit: true };
    },
  });

  // What every module of a process shares: the globals, the built-in classes with their prototypes, and the built-in modules.
  const isThing = (value: unknown): value is Thing => (typeof value === 'object' && value !== null) || typeof value === 'function';
  const shared = new Set<Thing>(), self: unknown = process;
  const share = (value: unknown): void => {
    for (let object = value; isThing(object); object = Object.getPrototypeOf(object)) {
      if (object === self || shared.has(object)) return;
      shared.add(object);
      const prototype = Object.getOwnPropertyDescriptor(object, 'prototype');
      if (prototype !== undefined && 'value' in prototype) share(prototype.value);
    }
  };
  share(globalThis);
  for (const { value } of Object.values(Object.getOwnPropertyDescriptors(globalThis))) share(value);
  for (const name of ['assert', 'assert/strict', 'util', 'path', 'url', 'buffer', 'events', 'crypto']) {
    const builtin: unknown = process.getBuiltinModule(name);
    share(builtin);
    if (isThing(builtin)) {
      for (const { value } of Object.values(Object.getOwnPropertyDescriptors(builtin))) share(value);
    }
  }
  share(util.inspect.styles); share(util.inspect.colors);
  share([][Symbol.iterator]()); share(new Map().entries()); share(new Set().entries()); share(''[Symbol.iterator]()); share('a'.matchAll(/a/g));
  share((function* () { yield 0; })); share((function* () { yield 0; })());
  share(async () => 0); share((async function* () { yield 0; })());
  const hidden = (): string => JSON.stringify([events.defaultMaxListeners, util.inspect.defaultOptions]);
  const photograph = () => [...shared].map(object => ({ object, parent: Object.getPrototypeOf(object) as unknown, open: Object.isExtensible(object),
    own: new Map(Reflect.ownKeys(object).map(key => [key, Object.getOwnPropertyDescriptor(object, key)])) }));
  let clean: ReturnType<typeof photograph> = [], cleanHidden = '';
  const SCRATCH = new Set<PropertyKey>(['__SISO_MUTANT_ID']);
  const dirtied = (): boolean => hidden() !== cleanHidden || clean.some(({ object, parent, open, own }) => {
    if (Object.getPrototypeOf(object) !== parent || Object.isExtensible(object) !== open) return true;
    const keys = Reflect.ownKeys(object);
    return keys.length !== own.size || keys.some(key => {
      if (SCRATCH.has(key)) return false;
      const was = own.get(key), now = Object.getOwnPropertyDescriptor(object, key);
      return was === undefined || now === undefined || !Object.is(was.value, now.value) || was.get !== now.get || was.set !== now.set
        || was.writable !== now.writable || was.enumerable !== now.enumerable || was.configurable !== now.configurable;
    });
  });

  const turn = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });
  const resources = (): number => process.getActiveResourcesInfo().filter(name => name !== 'Immediate').length;

  /** How the TAP report of `node --test` would file this failure: by the `code` it prints. */
  const failure = (error: unknown): 'assertion' | 'error' | 'unknown' => {
    if (!(error instanceof Error) || (error instanceof RangeError && /call stack/.test(error.message))) return 'unknown';
    const own = (name: string): unknown => Reflect.get(error, name);
    const code = own('code');
    const printed = [own('message'), own('name'), own('actual'), own('expected')]
      .map(value => (typeof value === 'string' ? value : util.inspect(value, { depth: Infinity, maxArrayLength: null }))).join('\n');
    if (code === 'ERR_TEST_FAILURE' || printed.includes('ERR_ASSERTION')) return 'unknown';
    return code === 'ERR_ASSERTION' ? 'assertion' : 'error';
  };

  const runBody = async (body: Body, quiet: number): Promise<'passed' | 'assertion' | 'error' | 'unknown'> => {
    let result: unknown;
    try { result = body.call(context, context); } catch (error) { return failure(error); }
    if (!util.types.isPromise(result)) return result === registration ? 'unknown' : 'passed';
    const settled = async (): Promise<'passed' | 'assertion' | 'error' | 'unknown'> => {
      try { await result; } catch (error) { return failure(error); }
      return 'passed';
    };
    // With no timer and nothing open, a promise still pending after the queue ran dry will never settle.
    const drained = async (): Promise<'unknown'> => {
      for (let pass = 0; pass < 3 || resources() > quiet; pass++) await turn();
      return 'unknown';
    };
    return Promise.race([settled(), drained()]);
  };

  const runGroup = async (files: readonly string[]): Promise<SchemataVerdict | 'unknown'> => {
    epoch++;
    registered = [];
    const quiet = resources();
    for (const file of files) {
      const before = registered.length;
      phase = 'load';
      try { await import(`${ROOT}${file}?e=${epoch}`); } catch (error) { doubt(`the project does not load: ${String(error)}`); }
      if (over || unsure) break;
      if (registered.length === before) doubt('a file without a test');
    }
    phase = 'run';
    let failed = 0, asserted = 0;
    for (const body of over || unsure ? [] : registered) {
      const ended = await runBody(body, quiet);
      if (over) break;
      if (ended === 'unknown') { doubt('a failure of an unusual kind'); break; }
      if (ended !== 'passed') failed++;
      if (ended === 'assertion') asserted++;
    }
    phase = 'idle';
    await turn(); await turn();
    if (resources() > quiet) doubt('something still open');
    if (over) return 'timeout';
    if (unsure) return 'unknown';
    return failed === 0 ? 'passed' : asserted === failed ? 'assertion' : 'error';
  };

  const run = async (job: Job): Promise<Reply> => {
    ownSource = job.source; budget = job.budget; ticks = 0; over = false; unsure = '';
    Reflect.set(globalThis, '__SISO_MUTANT_ID', job.index);
    let outcome: SchemataVerdict | 'unknown' = 'passed', stale = false;
    for (const files of groups) {
      if (stale) { outcome = 'unknown'; doubt('a changed global'); break; }
      outcome = await runGroup(files);
      stale = dirtied();
      if (outcome !== 'passed') break;
    }
    return { outcome, why: unsure, ticks, stale: stale || unsure !== '' };
  };
  const answer = (reply: Reply): void => {
    port.postMessage(reply);
    Atomics.add(bell, 0, 1);
    Atomics.notify(bell, 0);
  };
  port.on('message', (job: Job) => {
    if (clean.length === 0) { clean = photograph(); cleanHidden = hidden(); }
    void run(job).then(answer, () => { answer({ outcome: 'unknown', why: 'the worker failed', ticks, stale: true }); });
  });
}

// --- the pool
/** A million passes is 25 ms: real mutants take more and then fail an assertion. This many bare ones take about half a second. A mutant
 *  that takes more and would still end is called a timeout, which no gate counts as a kill. */
const LOOP_FLOOR = 100_000_000;
const RUNS_PER_WORKER = 200; // every run leaves its modules in the worker's module cache for good
/** Node gives a process's own thread 984 KiB of stack. V8 keeps 192 KiB of a worker's back, so this comes to the same depth. */
const LIMITS = { maxOldGenerationSizeMb: 512, stackSizeMb: (984 + 192) / 1024 };

interface Slot { readonly worker: Worker; readonly port: MessagePort; runs: number; job: number | null; deadline: number }

function isReply(value: unknown): value is Reply {
  return typeof value === 'object' && value !== null && 'outcome' in value && 'ticks' in value && 'stale' in value;
}

/** The parent only ever waits on shared memory, so a synchronous gate can use the pool. */
class Pool {
  readonly #boot: Omit<Boot, 'port' | 'signal'>;
  readonly #startMs: number;
  readonly #signal = new SharedArrayBuffer(4);
  readonly #slots = new Set<Slot>();
  started = 0;

  constructor(boot: Omit<Boot, 'port' | 'signal'>, startMs: number) { this.#boot = boot; this.#startMs = startMs; }

  #open(): Slot {
    const { port1, port2 } = new MessageChannel();
    const workerData: Boot = { ...this.#boot, port: port2, signal: this.#signal };
    const worker = new Worker(`(${workerMain.toString()})()`, { eval: true, execArgv: [], env: { TZ: 'UTC' }, stdout: true, stderr: true,
      resourceLimits: LIMITS, workerData, transferList: [port2] });
    worker.on('error', () => { port1.close(); }); // it gave no answer, and its deadline already says so
    worker.unref();
    port1.unref();
    const slot: Slot = { worker, port: port1, runs: 0, job: null, deadline: 0 };
    this.#slots.add(slot);
    this.started++;
    return slot;
  }

  #drop(slot: Slot): void {
    this.#slots.delete(slot);
    slot.port.close();
    void slot.worker.terminate();
  }

  close(): void { for (const slot of this.#slots) this.#drop(slot); }

  /** One answer per job; null for a worker that said nothing within `wallMs`. */
  run(jobs: readonly Job[], size: number, wallMs: number): (Reply | null)[] {
    const answers: (Reply | null)[] = jobs.map(() => null), bell = new Int32Array(this.#signal);
    let next = 0, open = jobs.length;
    while (open > 0) {
      while (this.#slots.size < Math.min(size, open)) this.#open();
      for (const slot of this.#slots) {
        const job = jobs[next];
        if (slot.job !== null || job === undefined) continue;
        slot.deadline = performance.now() + wallMs + (slot.runs === 0 ? this.#startMs : 0);
        slot.job = next++;
        slot.runs++;
        slot.port.postMessage(job, []);
      }
      const seen = Atomics.load(bell, 0);
      let heard = false;
      for (const slot of this.#slots) {
        if (slot.job === null) continue;
        const message: unknown = receiveMessageOnPort(slot.port)?.message, late = performance.now() > slot.deadline;
        if (!isReply(message) && !late) continue;
        const reply = isReply(message) ? message : null;
        answers[slot.job] = reply;
        slot.job = null;
        open--;
        heard = true;
        if (reply === null || reply.stale || slot.runs >= RUNS_PER_WORKER) this.#drop(slot);
      }
      if (heard) continue;
      const first = Math.min(...[...this.#slots].filter(slot => slot.job !== null).map(slot => slot.deadline));
      Atomics.wait(bell, 0, seen, Math.max(1, first - performance.now() + 1));
    }
    return answers;
  }
}

// --- the door
export interface SchemataPlan {
  /** The project by portable relative path; undefined for a file it does not have. */
  readonly read: Read;
  readonly target: string;
  readonly tests: readonly string[];
  readonly mutants: readonly Mutant[];
  /** The caller's own limit for one mutant. A worker gets less: it is only ever cut short in favour of a real process. */
  readonly timeoutMs: number;
  /** Run every test file with modules of its own, as `node --test` does by default. */
  readonly isolateFiles?: boolean;
  /** Loop passes a mutant may take: by default 100 times what the unchanged project takes, and at least LOOP_FLOOR. */
  readonly tickBudget?: number;
  readonly workers?: number;
}

export interface SchemataRun {
  /** Why no worker could judge this project, or null. */
  readonly unsupported: string | null;
  /** By mutant id. A mutant that is not here needs a process of its own. */
  readonly verdicts: ReadonlyMap<string, SchemataVerdict>;
  /** Why each of the others has no verdict. */
  readonly undecided: ReadonlyMap<string, string>;
  readonly placed: number;
  readonly workers: number;
}

export function runWorkerSchemata(plan: SchemataPlan): SchemataRun {
  const { target, tests, mutants, timeoutMs } = plan;
  const verdicts = new Map<string, SchemataVerdict>(), undecided = new Map<string, string>();
  const refuse = (unsupported: string): SchemataRun => ({ unsupported, verdicts, undecided, placed: 0, workers: 0 });
  const ts = loadCompiler();
  if (ts === null) return refuse('typescript is not installed');
  const host = hostOf(), project = resolveProject(ts, plan, host), original = project.files.get(target);
  if (project.reason !== null || original === undefined) return refuse(project.reason ?? `${target} is not in the project`);

  // A mutant is looked at like the project itself: it may be the one that reaches for the process.
  const eligible = mutants.filter(mutant => {
    const text = mutatedText(original.text, mutant), found = scan(ts, parseCode(ts, target, text), host);
    const why = found.reason ?? (found.imports.some(name => !project.imports.has(name)) ? 'imports something else'
      : toJavaScript(target, text) === null ? 'does not parse' : null);
    if (why !== null) undecided.set(mutant.id, why);
    return why === null;
  });
  const judge = (share: boolean): SchemataRun => {
    const compiled = compileWith(ts, target, original.text, eligible, share), modules = new Map<string, string>();
    for (const [file, source] of project.files) {
      const code = toJavaScript(file, file === target ? compiled.source : insert(source.text, loopTicks(ts, source)));
      if (code === null) return refuse(`${file} is not erasable TypeScript`);
      modules.set(file, code);
    }
    const jobs = eligible.map((mutant, index) => {
      const own = compiled.unplaced.get(index);
      return { mutant, index, source: own === undefined ? null : toJavaScript(target, own) };
    });
    const pool = new Pool({ target, modules, groups: plan.isolateFiles === true ? tests.map(test => [test]) : [tests] }, timeoutMs);
    try {
      const started = performance.now();
      const [baseline] = pool.run([{ index: -1, budget: Number.MAX_SAFE_INTEGER, source: null }], 1, timeoutMs);
      if (baseline?.outcome !== 'passed') {
        return refuse(`the unchanged project is not green in a worker: ${baseline?.why || (baseline?.outcome ?? 'no answer')}`);
      }
      const wallMs = Math.min(timeoutMs, Math.max(10_000, 20 * (performance.now() - started)));
      const budget = plan.tickBudget ?? Math.max(LOOP_FLOOR, 100 * baseline.ticks);
      const size = plan.workers ?? Math.max(1, Math.min(4, availableParallelism() - 1, Math.ceil(jobs.length / 8)));
      const answers = pool.run(jobs.map(({ index, source }) => ({ index, source, budget })), size, wallMs);
      for (const [at, { mutant }] of jobs.entries()) {
        const reply = answers[at];
        if (!reply) undecided.set(mutant.id, 'no answer in time');
        else if (reply.outcome === 'unknown') undecided.set(mutant.id, reply.why);
        else verdicts.set(mutant.id, reply.outcome);
      }
      return { unsupported: null, verdicts, undecided, placed: compiled.placed.length, workers: pool.started };
    } finally { pool.close(); }
  };
  // One mutant can spoil the text it shares with the others. Then each gets a text of its own.
  const shared = judge(true);
  return shared.unsupported !== null && eligible.length > 0 ? judge(false) : shared;
}
