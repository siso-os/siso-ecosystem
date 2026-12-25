// SPDX-License-Identifier: MIT
// One warm Node process of warm-spawn.ts. It runs `node <file.ts> <args>` again and again, each time as if in a new process:
//   modules      every call makes new instances of every module, so no state is left from the last call. Every source is read again and compared byte
//                for byte: only its stripped text and its compiled code are kept, and only for the very same bytes. A date is never believed.
//   the process  cwd, environment, arguments, exit code and the files behind 0, 1 and 2 are set for each call, so programs it starts get them too.
//   the end      a call is over when Node says that nothing is left to do, or at process.exit().
//   anything odd what a next call could notice (a changed built-in or global, a listener, a timer without a claim on the process, a pid that was read)
//                is not repaired: this process then ends as any other would, and the pool starts a new one.
// What it cannot do as a new process would it says before anything has run (`cold`), and the caller starts a real one.
// Known limits: what Node keeps only inside itself (which DNS servers to ask) is not seen. At the bottom of a stack, where a real process has lines about
// Node's own files, there are lines about this one. After process.exit(), a `finally` or `catch` on the way out runs with its output closed and its
// imported built-ins dead; a built-in that was copied to a variable before still works there.
//
// Start: node --experimental-vm-modules --experimental-import-meta-resolve warm-spawn-worker.ts <folder with the pipes `jobs` and `said`>
import asyncHooks from 'node:async_hooks';
import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, constants, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import loader, { isBuiltin, stripTypeScriptTypes, syncBuiltinESMExports } from 'node:module';
import { Server, Socket } from 'node:net';
import { dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import v8 from 'node:v8';
import { SourceTextModule, SyntheticModule, type Module } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { isWarmJob, type WarmJob } from './warm-spawn.ts';

/** In Node since 24.8 and 22.21, not yet in its types. */
type Program = SourceTextModule & { linkRequests(modules: readonly Module[]): void; instantiate(): void; createCachedData(): Buffer };
const isProgram = (x: SourceTextModule): x is Program => ['linkRequests', 'instantiate', 'createCachedData'].every((name) => name in x);
interface Kept { readonly bytes: Buffer; readonly source: string; readonly code: Buffer }
interface Call {
  readonly main: string;
  readonly modules: Map<string, Module>;
  /** Folders whose .ts files are modules. */
  readonly types: Map<string, boolean>;
  readonly started: Map<Module, Promise<void>>;
  /** What Node itself has loaded for it, by who asked for what. */
  readonly outside: Map<string, Module>;
}
const newCall = (main: string): Call => ({ main, modules: new Map(), types: new Map(), started: new Map(), outside: new Map() });
type Exports = ReadonlyMap<string, unknown>;

const [folder = ''] = process.argv.slice(2), { pid } = process, nodeModule = process.getBuiltinModule.bind(process);
const MAX_CALLS = 500, MAX_BYTES = 1_500_000_000;
const EXIT = new Error('process.exit() was called');
/** This program needs a process of its own, and nothing of it has run yet. */
class Cold extends Error {}
/** It imports what only Node itself can load, such as a package: that stays in a process for good. */
class Outside extends Cold {
  readonly to: string;
  readonly from: string;
  constructor(to: string, from: string, message = to) {
    super(message);
    this.to = to;
    this.from = from;
  }
}

// ---- What is kept between calls: text and code of the same bytes, and Node's own modules.
const kept = new Map<string, Kept>();
const builtins = new Map<string, { readonly module: Module; readonly real: Exports; readonly set: (values: Exports) => void }>();
const OWN_PROCESS = new Set(['node:test', 'node:test/reporters', 'node:inspector', 'node:inspector/promises', 'node:repl', 'node:cluster']);

function builtin(specifier: string): Module {
  const id = specifier.startsWith('node:') ? specifier : `node:${specifier}`, known = builtins.get(id);
  if (known !== undefined) return known.module;
  const all = nodeModule(id);
  if (all === undefined) throw new Cold(id);
  // Who imports process.pid or stdin by name cannot be seen using it. Here the name is missing: the program does not link and gets its own process.
  const names = Object.keys(all).filter((name) => !(id === 'node:process' && (name === 'pid' || name === 'stdin')));
  const real = new Map<string, unknown>([...names.map((name): [string, unknown] => [name, Reflect.get(all, name)]), ['default', all]]);
  const module = new SyntheticModule([...real.keys()], () => { set(real); }, { identifier: id });
  const set = (values: Exports): void => { for (const [name, value] of values) module.setExport(name, value); };
  things.add(all);
  watched.push(snapshot(all));
  builtins.set(id, { module, real, set });
  return module;
}

// ---- The modules of one call.
/** Node reads a .ts or .js file as a module only where the nearest package.json says so. */
function isModule(folderOf: string, types: Map<string, boolean>): boolean {
  const known = types.get(folderOf);
  if (known !== undefined) return known;
  let found = dirname(folderOf) !== folderOf && isModule(dirname(folderOf), types);
  try {
    const manifest = parseJson(readFileSync(join(folderOf, 'package.json'), 'utf8'));
    found = isRecord(manifest) && manifest['type'] === 'module';
  } catch (error) {
    if (!(error instanceof Error && 'code' in error)) throw new Cold('a package.json that cannot be read');
  }
  types.set(folderOf, found);
  return found;
}
function readSource(path: string): Kept | { readonly bytes: Buffer; readonly source: string; readonly code: undefined } {
  const bytes = readFileSync(path), before = kept.get(path);
  if (before?.bytes.equals(bytes) === true) return before;
  const text = bytes.toString('utf8');
  if (/^(?:\w+\.)?(?:registerHooks|register|syncBuiltinESMExports)\(/m.test(text)) throw new Cold('it changes how Node loads modules');
  return { bytes, source: path.endsWith('ts') ? stripTypeScriptTypes(text) : text, code: undefined };
}
/** This file and all it imports, new for this call and linked. Throws `Cold` or the reader's own error while nothing has run yet. */
function load(asked: string, by: string, isJson: boolean, call: Call): Module {
  const fresh: Program[] = [];
  const open = (name: string, json: boolean): Module => {
    const path = realpathSync.native(name), id = pathToFileURL(path).href, known = call.modules.get(id);
    if (known !== undefined) return known;
    if (json) {
      const value = parseJson(readFileSync(path, 'utf8'));
      const data = new SyntheticModule(['default'], () => { data.setExport('default', value); }, { identifier: id });
      call.modules.set(id, data);
      return data;
    }
    const kind = extname(path);
    const asModule = kind === '.mts' || kind === '.mjs' || ((kind === '.ts' || kind === '.js') && isModule(dirname(path), call.types));
    if (!asModule) return outside(id, id, `${path} is not a module`);
    const { bytes, source, code } = readSource(path);
    const made = new SourceTextModule(source, {
      identifier: id, ...(code === undefined ? {} : { cachedData: code }),
      initializeImportMeta: (meta) => {
        Object.assign(meta, { dirname: dirname(path), filename: path, main: id === call.main, resolve: (to: string) => import.meta.resolve(to, id), url: id });
      },
      importModuleDynamically: (to: string, _from: unknown, how: Readonly<Record<string, unknown>>) => importLater(to, id, how['type'] === 'json', call),
    });
    if (!isProgram(made)) throw new Cold('this Node is too old for it');
    if (code === undefined) kept.set(path, { bytes, source, code: made.createCachedData() });
    call.modules.set(id, made);
    fresh.push(made);
    return made;
  };
  const outside = (to: string, from: string, why: string): Module => {
    const known = call.outside.get(`${to} ${from}`);
    if (known === undefined) throw new Outside(to, from, why);
    return known;
  };
  const wanted = (to: string, from: string, json: boolean): Module => {
    if (isBuiltin(to)) return OWN_PROCESS.has(to) ? outside(to, from, to) : builtin(to);
    if (!/^(?:\.{0,2}\/|file:)/.test(to)) return outside(to, from, `${to} is a package`);
    return open(fileURLToPath(new URL(to, from)), json);
  };
  try {
    const root = wanted(asked, by, isJson);
    for (const module of fresh) { // grows while it is read
      module.linkRequests(module.moduleRequests.map((r) => wanted(r.specifier, module.identifier, r.attributes['type'] === 'json')));
    }
    if (fresh[0] === root) fresh[0].instantiate(); // or else it was here before, and linked
    return root;
  } catch (error) {
    for (const { identifier } of fresh) call.modules.delete(identifier); // half linked: of no use to a later import()
    throw error;
  }
}
/** `import()`: the program runs already, so there is no way back to a real process. */
async function importLater(to: string, from: string, json: boolean, call: Call): Promise<Module> {
  let module: Module;
  try {
    module = load(to, from, json, call);
  } catch (error) {
    if (error instanceof Outside) { // Node loads just that one, and all else stays as it is. Then again.
      const { to: name, from: by } = error, url = import.meta.resolve(name, by), space: unknown = await import(url);
      last(`import(${name})`);
      if (typeof space !== 'object' || space === null) throw error;
      const all = new Map(Object.entries(space));
      const wrapped = new SyntheticModule([...all.keys()], () => { for (const [key, value] of all) wrapped.setExport(key, value); }, { identifier: url });
      call.outside.set(`${name} ${by}`, wrapped);
      return await importLater(to, from, json, call);
    }
    if (!(error instanceof Cold)) await fail(to, from);
    return refuse(`import(${to})`);
  }
  if (module.status !== 'evaluating' || call.started.has(module)) await run(module, call);
  return module;
}
/** A missing file, a slip in its text: Node has the right words for it. Comes back only if Node sees nothing wrong. */
async function fail(to: string, from: string): Promise<void> {
  try {
    await import(import.meta.resolve(to, from));
  } catch (error) {
    if (error instanceof Error) {
      const own = (text: string): string => text.replaceAll(`imported from ${import.meta.filename}`, `imported from ${fileURLToPath(from)}`);
      Object.defineProperty(error, 'stack', { configurable: true, writable: true, value: own(error.stack ?? '') });
      error.message = own(error.message);
    }
    last(`import(${to})`);
    throw error;
  }
}
function run(module: Module, { started }: Call): Promise<void> {
  const running = started.get(module) ?? module.evaluate();
  started.set(module, running);
  return running;
}

// ---- What a next call could notice.
/** Why this call is the last here; empty when it need not be. */
let odd = '';
/** Whatever has properties of its own. */
type Thing = Parameters<typeof Reflect.ownKeys>[0];
const things = new Set<Thing>();
interface Snapshot { readonly of: Thing; readonly keys: readonly PropertyKey[]; readonly were: readonly (PropertyDescriptor | undefined)[] }
let watched: Snapshot[] = [];
const CHANGES = new Set<PropertyKey>(['argv', 'execArgv', 'exitCode', '_exiting', '_events', '_eventsCount', 'domain', 'ppid']);
const keysOf = (of: Thing): PropertyKey[] => Reflect.ownKeys(of).filter((key) => !CHANGES.has(key));
function snapshot(of: Thing): Snapshot {
  const keys = keysOf(of);
  return { of, keys, were: keys.map((key) => Object.getOwnPropertyDescriptor(of, key)) };
}
/** The name of the first thing that is not as it was. */
function touched(): string {
  for (const { of, keys, were } of watched) {
    const now = keysOf(of);
    if (now.length !== keys.length) return `new ${now.filter((key) => !keys.includes(key)).map(String).join()}`;
    const changed = keys.find((key, i) => {
      const is = Object.getOwnPropertyDescriptor(of, key), was = were[i];
      if (is === undefined || was === undefined) return true;
      if (is.get === was.get && Object.is(is.value, was.value)) return false;
      return was.get === undefined || !('value' in is) || !Object.is(was.get.call(of), is.value); // Node puts some values there at the first look
    });
    if (changed !== undefined) return `changed ${String(changed)}`;
  }
  return '';
}
/** The few things about the process itself. The lowest free file number tells of a file that was left open. */
function state(): string {
  const free = openSync('/dev/null', 'r');
  closeSync(free);
  const heard = [process, ...outputs].map((x) => x.eventNames().map((name) => `${String(name)} ${String(x.listenerCount(name))}`).join());
  return [String(free), String(process.umask()), process.title, String(EventEmitter.defaultMaxListeners), ...heard].join(';');
}
/** See to it that `seen` hears when this is used, be it a function or a value. */
function notice<T extends Thing>(on: T, name: keyof T & string, seen: (name: string) => void): void {
  const before = Object.getOwnPropertyDescriptor(on, name);
  if (before === undefined) throw new Error(`warm-spawn: this Node has no ${name} here`);
  const { value, get } = before as { value?: unknown; get?: () => unknown };
  Object.defineProperty(on, name, typeof value === 'function'
    ? { ...before, value: function (this: unknown, ...args: unknown[]): unknown { seen(name); return Reflect.apply(value, this, args); } }
    : { configurable: true, enumerable: before.enumerable ?? true, get: () => { seen(name); return get === undefined ? value : Reflect.apply(get, on, []); } });
}
/** Right for this call and wrong for the next. */
const last = (name: string): void => { odd ||= name; };
/** Not even right for this call, which has begun: nobody may get an answer from it. */
const refuse = (name: string): never => {
  say(`refused - ${name}`);
  process.kill(pid, 'SIGKILL');
  throw EXIT; // never reached
};

// ---- One call after the other.
let call: Call | null = null, over = false, left: number | null = null, calls = 0;
// To open a pipe for reading waits for a writer. The pool may be gone by now, so for that moment this process is one itself.
const writer = openSync(join(folder, 'jobs'), constants.O_RDWR), jobs = openSync(join(folder, 'jobs'), constants.O_RDONLY);
closeSync(writer);
const said = openSync(join(folder, 'said'), constants.O_RDWR);
const say = (word: string): void => { writeSync(said, `${word}\n`); };
function aim(fd: 0 | 1 | 2, file: string): void {
  closeSync(fd);
  if (openSync(file, fd === 0 ? 'r' : 'w') !== fd) throw new Error(`warm-spawn: ${file} did not become ${String(fd)}`);
}
/** macOS puts this one into every process at its start. */
const MAC = '__CF_USER_TEXT_ENCODING', mac = process.env[MAC];
/** The same names and values, in the same order. */
function setEnvironment(env: Readonly<Record<string, string>>): void {
  const wanted = Object.entries(mac === undefined ? env : { ...env, [MAC]: env[MAC] ?? mac }), now = Object.entries(process.env);
  if (now.length === wanted.length && now.every(([name, value], i) => name === wanted[i]?.[0] && value === wanted[i][1])) return;
  for (const [name] of now) Reflect.deleteProperty(process.env, name);
  for (const [name, value] of wanted) process.env[name] = value;
}
function start({ file, args, cwd, env, ppid }: WarmJob): void {
  const main = pathToFileURL(realpathSync.native(file)).href, made = newCall(main), known = builtins.size, root = load(main, main, false, made);
  // Node may put something into the globals when it opens a part of itself. That is not this call's doing: nothing of it has run yet.
  if (builtins.size > known) watched = [...things].map(snapshot);
  call = made;
  over = false;
  left = null;
  calls++;
  aim(0, join(folder, 'in'));
  aim(1, join(folder, 'out'));
  aim(2, join(folder, 'err'));
  process.chdir(cwd);
  setEnvironment(env);
  process.argv = [process.execPath, file, ...args];
  process.exitCode = undefined;
  Object.defineProperty(process, 'ppid', { configurable: true, enumerable: true, value: ppid });
  setImmediate(() => undefined); // so that Node asks again whether there is anything left to do
  void follow(run(root, made));
}
async function follow(program: Promise<void>): Promise<void> {
  try {
    await program;
  } catch (error) {
    if (error !== EXIT) throw error; // Node then says it, and ends
  } finally {
    over = true;
  }
}
/** Wait for work, and begin it. Between calls this process does nothing at all. */
function next(): void {
  const bell = Buffer.alloc(1);
  while (call === null) {
    if (readSync(jobs, bell) === 0) { // the pool is gone, and could perhaps not clean up
      rmSync(dirname(folder), { recursive: true, force: true });
      leave(0);
    }
    try {
      const job = parseJson(readFileSync(join(folder, 'job.json'), 'utf8'));
      if (!isWarmJob(job)) throw new Cold('not a job');
      start(job);
    } catch (error) {
      if (call !== null) throw error;
      // Also when a file is missing or does not parse: the real process has the right words for that.
      say(`cold - ${error instanceof Error ? error.message.split('\n')[0] ?? '' : 'not an error'}`);
    }
  }
}
const leave = process.exit.bind(process), emit = process.emit.bind(process) as (name: string, ...args: unknown[]) => boolean;
process.exit = (code) => {
  if (left !== null) throw EXIT;
  if (code !== undefined) process.exitCode = code;
  const busy = process.getActiveResourcesInfo().find((name) => name !== 'Immediate');
  if (call === null || busy !== undefined || odd !== '' || state() !== quiet) {
    odd ||= `process.exit() with ${busy ?? 'something changed'}`;
    leave();
  }
  // The call ends here. What stands in a `finally` on the way out would not run in a real process, so it must not do anything here.
  left = Number(process.exitCode ?? 0);
  for (const fd of [0, 1, 2] as const) aim(fd, '/dev/null');
  const dead = (): never => { throw EXIT; };
  const corpse = (name: string, value: unknown): unknown => name === 'default' ? new Proxy({}, { get: dead }) : typeof value === 'function' ? dead : value;
  for (const { real, set } of builtins.values()) set(new Map([...real].map(([name, value]) => [name, corpse(name, value)])));
  throw EXIT;
};
process.emit = ((name: string, ...args: unknown[]): boolean => {
  const heard = emit(name, ...args);
  // Node prints an uncaught error only after this, so the caller waits until this process is gone.
  if (name === 'exit' && call !== null) say(`last ${String(left ?? process.exitCode ?? args[0])} ${odd || 'an uncaught error'}`);
  return heard;
}) as typeof process.emit;

function end(): void {
  if (call === null) return;
  if (!over) process.exitCode = 13; // an `await` at the top that nothing will ever answer
  if (left !== null) for (const { real, set } of builtins.values()) set(real);
  const now = state();
  odd ||= !over ? 'unanswered await' : now !== quiet ? `${quiet} -> ${now}` : touched();
  if (calls >= MAX_CALLS || process.memoryUsage.rss() > MAX_BYTES) odd ||= 'old age';
  if (odd !== '') return; // and Node ends this process
  const code = left ?? Number(process.exitCode ?? 0);
  for (const fd of [0, 1, 2] as const) aim(fd, '/dev/null');
  call = null;
  say(`done ${String(code)}`);
  next();
}

const timer = setTimeout(() => undefined, 0);
clearTimeout(timer);
for (const name of ['pid', 'stdin', 'getBuiltinModule', 'setUncaughtExceptionCaptureCallback'] as const) notice(process, name, last);
notice(AbortSignal, 'timeout', last);
notice(v8, 'setFlagsFromString', last);
notice(asyncHooks, 'createHook', last);
notice(loader, 'createRequire', last);
for (const name of ['registerHooks', 'register'] as const) notice(loader, name, refuse);
for (const kind of [Socket, Server, ChildProcess, Worker]) notice(kind.prototype as { unref(): unknown }, 'unref', last);
notice(Object.getPrototypeOf(timer) as { unref(): unknown }, 'unref', last);
const warn = process.emitWarning.bind(process);
process.emitWarning = () => undefined; // that this uses young parts of Node is not the caller's business
load(import.meta.resolve('./warm-spawn.ts'), import.meta.url, false, newCall('')); // the first of its kind is slow
process.emitWarning = warn;
process.execArgv = [];
for (const fd of [1, 2] as const) aim(fd, '/dev/null'); // so that Node takes both for files, which they will be
const outputs = [process.stdout, process.stderr];
// With its first pipe Node opens /dev/null and keeps it. Better now than in a call, where it would look like a file that was left open.
await new Promise<void>((closed) => { new Socket({ fd: openSync(join(folder, 'said'), constants.O_RDWR) }).once('close', () => { closed(); }).destroy(); });
process.on('warning', ({ name }) => { odd ||= name; });
process.on('beforeExit', end);
syncBuiltinESMExports();
notice(loader, 'syncBuiltinESMExports', refuse);
for (const one of [
  globalThis, process, console, Buffer, EventEmitter, Readable, inspect.defaultOptions, Math, JSON, Reflect, Object, Function, Array, String, Number, Boolean,
  Symbol, BigInt, Promise, RegExp, Date, Error, TypeError, Map, Set, WeakMap, WeakSet, ArrayBuffer, Uint8Array, URL, URLSearchParams, Intl, ...outputs,
]) {
  things.add(one);
  if ('prototype' in one && typeof one.prototype === 'object' && one.prototype !== null) things.add(one.prototype);
}
for (const name of ['assert/strict', 'crypto', 'fs/promises', 'http', 'os', 'process', 'timers/promises', 'util', 'worker_threads', 'zlib']) builtin(name);
watched = [...things].map(snapshot);
const quiet = state();
odd = '';
writeFileSync(join(folder, 'pid'), String(pid));
writeFileSync(`${folder}.idle`, '');
next();
