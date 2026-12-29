// SPDX-License-Identifier: MIT
// One warm Node process of warm-spawn.ts. It runs `node <file.ts> <args>` again and again, each time as if in a new process:
//   modules      every call makes new instances of every module, so no state is left from the last call. Every source is read again and compared in
//                full: only its stripped text and its compiled code are kept, and only for the very same text. A date is never believed.
//   the process  cwd, environment, arguments, exit code and the files behind 0, 1 and 2 are set for each call, so programs it starts get them too.
//   the end      a call is over when Node says that nothing is left to do, or at process.exit().
//   anything odd what a next call could notice (a changed built-in or global, a listener, a timer without a claim on the process, a pid that was read)
//                is not repaired: this process then ends as any other would, and the pool starts a new one.
// What it cannot do as a new process would it says before anything has run (`cold`), and the caller starts a real one.
// Known limits: what Node keeps only inside itself is seen where it is set through a function (DNS servers, FIPS, address families), not beyond that, and
// performance.now() and process.uptime() count from the start of this process. At the bottom of a stack, where a real process has lines about
// Node's own files, there are lines about this one. After process.exit(), a `finally` or `catch` on the way out runs with its output closed and its
// imported built-ins dead; a built-in that was copied to a variable before still works there. An `await` that nothing answers ends with 13 as it should,
// but without Node's warning that says where it stands.
//
// Start: node --experimental-vm-modules --experimental-import-meta-resolve warm-spawn-worker.ts <folder with the pipes `jobs` and `said`>
import asyncHooks from 'node:async_hooks';
import { ChildProcess } from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs, {
  closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import http from 'node:http';
import loader, { isBuiltin } from 'node:module';
import net, { Server, Socket } from 'node:net';
import { dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import v8, { deserialize, serialize } from 'node:v8';
import vm, { type Module, type SourceTextModule as TextModule } from 'node:vm';
import { MessagePort, Worker } from 'node:worker_threads';
import { isRecord, parseJson, writeFileWhole } from '../contract/contract.api.ts';
import { isWarmJob, type WarmJob } from './warm-spawn.ts';

/** In Node since 24.8 and 22.21, not yet in its types. */
type Program = TextModule & { linkRequests(modules: readonly Module[]): void; instantiate(): void; createCachedData(): Buffer };
/** One import of a file: a file by its path, or something only Node can load. The same file with another `?query` is another module. */
interface Want { readonly to: string; readonly path: string | null; readonly query: string; readonly json: boolean }
/** What a file with exactly this text is, for good: its code, and where its imports point. */
interface Kept {
  readonly text: string; readonly source: string; readonly id: string; readonly code: Buffer; readonly wants: readonly Want[];
}
interface Call {
  readonly main: string;
  readonly modules: Map<string, Module>;
  /** The same by the name that was asked for: where a name leads is looked up once in a call. */
  readonly names: Map<string, Module>;
  /** Folders whose .ts files are modules. */
  readonly types: Map<string, boolean>;
  readonly started: Map<Module, Promise<void>>;
  /** What Node itself has loaded for it, by who asked for what. */
  readonly outside: Map<string, Module>;
}
interface Prepared { readonly job: WarmJob; readonly call: Call; readonly root: Module }
const newCall = (main: string): Call => ({ main, modules: new Map(), names: new Map(), types: new Map(), started: new Map(), outside: new Map() });
type Exports = ReadonlyMap<string, unknown>;

const [folder = ''] = process.argv.slice(2), { pid } = process, nodeModule = process.getBuiltinModule.bind(process);
const MAX_BYTES = 700_000_000;
const EXIT = new Error('process.exit() was called');
const { SourceTextModule, SyntheticModule } = vm, { stripTypeScriptTypes } = loader;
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
/** Whoever does this at the top changes what is loaded after it. */
const HOOKS = /^(?:(\w+)\.)?(registerHooks|register|syncBuiltinESMExports)\(/gm;
/** Does the program do it, or is it only said in a text that it holds? The name has to be one of the module's own, and V8 knows: it refuses to
 *  export any other. */
const hooks = (text: string, source: string): boolean => [...text.matchAll(HOOKS)].some(([, on, does = '']) => {
  const name = on ?? does;
  if (name in globalThis) return true;
  try {
    return new SourceTextModule(`${source}\nexport { ${name} as ofItsOwn };`) instanceof SourceTextModule;
  } catch (error) {
    return !String(error).includes(`Export '${name}' is not defined in module`);
  }
});
const FILE = /^(?:\.{0,2}\/|file:)/;
const OWN_PROCESS = new Set(['node:test', 'node:test/reporters', 'node:inspector', 'node:inspector/promises', 'node:repl', 'node:cluster']);

function builtin(specifier: string): Module {
  const id = specifier.startsWith('node:') ? specifier : `node:${specifier}`, known = builtins.get(id);
  if (known !== undefined) return known.module;
  const all = nodeModule(id) ?? {};
  // Who imports process.pid or stdin by name cannot be seen using it. Here the name is missing: the program does not link and gets its own process.
  const names = Object.keys(all).filter((name) => !(id === 'node:process' && (name === 'pid' || name === 'stdin')));
  const real = new Map<string, unknown>([...names.map((name): [string, unknown] => [name, Reflect.get(all, name)]), ['default', all]]);
  const module = new SyntheticModule([...real.keys()], () => { set(real); }, { identifier: id });
  const set = (values: Exports): void => { for (const [name, value] of values) module.setExport(name, value); };
  if (id !== 'node:process' && id !== 'node:module') watchInside(all); // the first is watched by itself, and the second fills its tables as it works
  watched.push(snapshot(all)); // after the look inside: some getters give way to their value at the first one
  builtins.set(id, { module, real, set });
  return module;
}

/** What one process of the pool knows about a file the others need not find out: a new one is then as quick as the one it follows. */
const placeOf = (path: string): string => join(dirname(folder), 'kept', createHash('sha256').update(path).digest('hex'));
const isKept = (x: unknown): x is Kept => isRecord(x) && [x['text'], x['source'], x['id']].every((part) => typeof part === 'string')
  && Buffer.isBuffer(x['code']) && Array.isArray(x['wants']);
function keptByAnother(path: string, text: string): Kept | null {
  const place = placeOf(path);
  if (!existsSync(place)) return null;
  const found: unknown = deserialize(readFileSync(place));
  return isKept(found) && found.text === text ? found : null;
}
function share(path: string, what: Kept): void {
  writeFileWhole(placeOf(path), serialize(what));
}

/** That this file uses young parts of Node is not the program's business. */
function quietly<T>(work: () => T): T {
  const before = Object.getOwnPropertyDescriptor(process, 'emitWarning') ?? {};
  process.emitWarning = () => undefined;
  try {
    return work();
  } finally {
    Object.defineProperty(process, 'emitWarning', before);
  }
}

// ---- The modules of one call.
/** Node reads a .ts or .js file as a module only where the nearest package.json says so. */
function isModule(folderOf: string, types: Map<string, boolean>): boolean {
  const known = types.get(folderOf);
  if (known !== undefined) return known;
  const file = join(folderOf, 'package.json');
  let found = false;
  if (existsSync(file)) {
    const manifest = parseJson(readFileSync(file, 'utf8'));
    found = isRecord(manifest) && manifest['type'] === 'module';
  } else if (dirname(folderOf) !== folderOf) found = isModule(dirname(folderOf), types);
  types.set(folderOf, found);
  return found;
}
/** For import.meta.resolve(). Where a package is Node looks up once and never again. */
function resolveFor(to: string, from: string): string {
  if (!isBuiltin(to) && !FILE.test(to)) last('import.meta.resolve()');
  return import.meta.resolve(to, from);
}
/** Where an import of this file points. The file system is not asked: that is for every call to do. */
function pointer(to: string, from: string, json: boolean): Want {
  if (isBuiltin(to) || !FILE.test(to)) return { to, json, path: null, query: '' };
  const url = new URL(to, from);
  return { to, json, path: fileURLToPath(url), query: `${url.search}${url.hash}` };
}
/** This file and all it imports, new for this call and linked. Throws `Cold` or the reader's own error while nothing has run yet. */
function load(asked: string, by: string, isJson: boolean, call: Call): Module {
  const fresh: { readonly module: Program; readonly kept: Kept }[] = [];
  const program = (path: string, query: string): Module => {
    const kind = extname(path), text = readFileSync(path, 'utf8'), before = query === '' ? kept.get(path) : undefined;
    const id = before?.id ?? `${pathToFileURL(path).href}${query}`;
    const asModule = kind === '.mts' || kind === '.mjs' || ((kind === '.ts' || kind === '.js') && isModule(dirname(path), call.types));
    if (!asModule) return outside(id, id, `${path} is not a module`);
    const same = before?.text === text ? before : query === '' ? keptByAnother(path, text) : null;
    const source = same?.source ?? (path.endsWith('ts') ? quietly(() => stripTypeScriptTypes(text)) : text);
    if (same === null && hooks(text, source)) throw new Cold('it changes how Node loads modules');
    const module = new SourceTextModule(source, {
      identifier: id, ...(same === null ? {} : { cachedData: same.code }),
      initializeImportMeta: (meta) => {
        Object.assign(meta, { dirname: dirname(path), filename: path, main: id === call.main, resolve: (to: string) => resolveFor(to, id), url: id });
      },
      importModuleDynamically: (to: string, _from: unknown, how: Readonly<Record<string, unknown>>) => importLater(to, id, how['type'] === 'json', call),
    }) as Program;
    const now = same ?? {
      text, source, id, code: module.createCachedData(), wants: module.moduleRequests.map((r) => pointer(r.specifier, id, r.attributes['type'] === 'json')),
    };
    if (same === null && query === '') share(path, now);
    if (query === '') kept.set(path, now);
    fresh.push({ module, kept: now });
    return module;
  };
  const data = (path: string): Module => {
    const value = parseJson(readFileSync(path, 'utf8'));
    const module = new SyntheticModule(['default'], () => { module.setExport('default', value); });
    return module;
  };
  const open = (name: string, query: string, json: boolean): Module => {
    const rest = json ? `${query} as data` : query, full = `${name}${rest}`, known = call.names.get(full);
    if (known !== undefined) return known;
    const path = realpathSync.native(name), key = `${path}${rest}`, module = call.modules.get(key) ?? (json ? data(path) : program(path, query));
    call.modules.set(key, module);
    call.names.set(full, module);
    return module;
  };
  const outside = (to: string, from: string, why: string): Module => {
    const known = call.outside.get(`${to} ${from}`);
    if (known === undefined) throw new Outside(to, from, why);
    return known;
  };
  const wanted = ({ to, path, query, json }: Want, from: string): Module => {
    if (path !== null) return open(path, query, json);
    return !isBuiltin(to) || OWN_PROCESS.has(to) ? outside(to, from, isBuiltin(to) ? to : `${to} is a package`) : builtin(to);
  };
  try {
    const root = wanted(pointer(asked, by, isJson), by);
    for (const { module, kept: { wants, id } } of fresh) module.linkRequests(wants.map((want) => wanted(want, id))); // `fresh` grows while it is read
    if (fresh[0]?.module === root) fresh[0].module.instantiate(); // or else it was here before, and linked
    return root;
  } catch (error) { // half linked modules are of no use to a later import()
    const half = new Set<Module>(fresh.map(({ module }) => module));
    for (const map of [call.modules, call.names]) for (const [name, module] of map) if (half.has(module)) map.delete(name);
    throw error;
  }
}
/** Node loads just this one, and all else stays as it is. */
async function loadOutside({ to, from }: Outside, call: Call): Promise<void> {
  last(`import(${to})`);
  const url = import.meta.resolve(to, from), space: unknown = await import(url);
  const all = new Map(Object.entries(isRecord(space) ? space : {}));
  const module = new SyntheticModule([...all.keys()], () => { for (const [name, value] of all) module.setExport(name, value); }, { identifier: url });
  call.outside.set(`${to} ${from}`, module);
}
/** `import()`: the program runs already, so there is no way back to a real process. */
async function importLater(to: string, from: string, json: boolean, call: Call): Promise<Module> {
  let module: Module | null = null;
  while (module === null) {
    try {
      module = load(to, from, json, call);
    } catch (error) {
      if (error instanceof Outside) await loadOutside(error, call); // one more of them every time
      else {
        if (!(error instanceof Cold)) await fail(to, from);
        return refuse(`import(${to})`);
      }
    }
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
const isThing = (x: unknown): x is Thing => (typeof x === 'object' && x !== null) || typeof x === 'function';
interface Snapshot { readonly of: Thing; readonly keys: readonly PropertyKey[]; readonly were: readonly (PropertyDescriptor | undefined)[] }
let watched: Snapshot[] = [];
const CHANGES = new Set<PropertyKey>(['argv', 'execArgv', 'exitCode', '_exiting', '_events', '_eventsCount', 'domain', 'ppid']);
const keysOf = (of: Thing): PropertyKey[] => Reflect.ownKeys(of).filter((key) => !CHANGES.has(key));
function snapshot(of: Thing): Snapshot {
  const keys = keysOf(of);
  return { of, keys, were: keys.map((key) => Object.getOwnPropertyDescriptor(of, key)) };
}
/** What stands behind a getter that also can be set, such as http.globalAgent: the getter stays the same when it is. */
const behind: { readonly of: Thing; readonly key: PropertyKey; readonly was: unknown }[] = [];
const inside = new Set<Thing>();
/** The parts of a built-in module that have parts themselves: fs.promises, http.globalAgent with its lists, the prototype of every class. */
function watchInside(of: Thing, depth = 2): void {
  for (const key of Object.keys(of)) { // a hidden getter may be one that warns, or that changes by this very look
    const value: unknown = Reflect.get(of, key);
    if (Object.getOwnPropertyDescriptor(of, key)?.set !== undefined) behind.push({ of, key, was: value });
    const part: unknown = typeof value === 'function' ? Reflect.get(value, 'prototype') : value;
    if (!isThing(part) || ArrayBuffer.isView(part) || things.has(part) || inside.has(part)) continue;
    inside.add(part);
    if (depth > 1 && typeof value !== 'function') watchInside(part, depth - 1);
    watched.push(snapshot(part));
    if (typeof value === 'function') continue;
    if (part instanceof EventEmitter) { // `CHANGES` leaves out who listens
      const heard: unknown = Reflect.get(part, '_events');
      if (isThing(heard)) watched.push(snapshot(heard));
    }
  }
}
/** The name of the first thing that is not as it was. */
function touched(): string {
  const other = behind.find(({ of, key, was }) => !Object.is(Reflect.get(of, key), was));
  if (other !== undefined) return `changed ${String(other.key)}`;
  for (const { of, keys, were } of watched) {
    const now = keysOf(of);
    if (now.length > keys.length) return `new ${now.filter((key) => !keys.includes(key)).map(String).join()}`;
    const changed = keys.find((key, i) => {
      const is = Object.getOwnPropertyDescriptor(of, key), was = were[i];
      return key !== now[i] || is?.get !== was?.get || !Object.is(is?.value, was?.value);
    });
    if (changed !== undefined) return `changed ${String(changed)}`;
  }
  return '';
}
/** The few things about the process itself. All open file numbers, not just the lowest free one: a file may be left open above a gap. */
function state(): string {
  const open = readdirSync('/dev/fd').toSorted().join();
  const heard = [process, ...outputs].map((x) => x.eventNames().map((name) => `${String(name)} ${String(x.listenerCount(name))}`).join());
  return [open, String(crypto.getFips()), String(process.umask()), process.title, String(EventEmitter.defaultMaxListeners), ...heard].join(';');
}
/** See to it that `seen` hears when this is used, be it a function or a value. */
function notice<T extends Thing>(on: T, name: keyof T & string, seen: (name: string) => void): void {
  const before = Object.getOwnPropertyDescriptor(on, name) as { value?: unknown; get?: () => unknown; enumerable: boolean };
  const { value, get, enumerable } = before;
  Object.defineProperty(on, name, typeof value === 'function'
    ? { ...before, value: function (this: unknown, ...args: unknown[]): unknown { seen(name); return Reflect.apply(value, this, args); } }
    : { configurable: true, enumerable, get: () => { seen(name); return get === undefined ? value : Reflect.apply(get, on, []); } });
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
let over = false, left: number | null = null, zone: string | undefined;
// To open a pipe for reading waits for a writer. The pool may be gone by now, so for that moment this process is one itself.
const writer = openSync(join(folder, 'jobs'), constants.O_RDWR), jobs = openSync(join(folder, 'jobs'), constants.O_RDONLY);
closeSync(writer);
const said = openSync(join(folder, 'said'), constants.O_RDWR);
const say = (word: string): void => { writeSync(said, `${word}\n`); };
function aim(fd: 0 | 1 | 2, file: string): void {
  closeSync(fd); // the lowest free one now, and that is what the next file gets
  openSync(file, fd === 0 ? 'r' : 'w');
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
/** The program of the next job, read and linked, in its folder. Nothing of it has run. */
function prepare(): Prepared {
  const job = parseJson(readFileSync(join(folder, 'job.json'), 'utf8'));
  if (!isWarmJob(job)) throw new Cold('not a job');
  const main = pathToFileURL(realpathSync.native(job.file)).href, call = newCall(main), root = load(main, main, false, call);
  process.chdir(job.cwd);
  return { job, call, root };
}
function start({ job: { file, args, env, ppid }, call, root }: Prepared): void {
  over = false;
  left = null;
  aim(0, join(folder, 'in'));
  aim(1, join(folder, 'out'));
  aim(2, join(folder, 'err'));
  setEnvironment(env);
  zone = env['TZ'];
  process.argv = [process.execPath, file, ...args];
  process.exitCode = undefined;
  Object.defineProperty(process, 'ppid', { configurable: true, enumerable: true, value: ppid });
  setImmediate(() => undefined); // so that Node asks again whether there is anything left to do
  void follow(run(root, call));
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
  let program: Prepared | null = null;
  while (program === null) {
    if (readSync(jobs, Buffer.alloc(1)) === 0) { // the pool is gone, and could perhaps not clean up
      rmSync(dirname(folder), { recursive: true, force: true });
      leave(0);
    }
    try {
      program = prepare();
    } catch (error) { // also when a file is missing or does not parse: the real process has the right words for that
      say(`cold - ${String(error).replaceAll(/\s+/g, ' ')}`);
    }
  }
  start(program);
}
const leave = process.exit.bind(process), emit = process.emit.bind(process) as (name: string, ...args: unknown[]) => boolean;
process.exit = (code) => {
  if (left !== null) throw EXIT;
  if (code !== undefined) process.exitCode = code;
  const busy = process.getActiveResourcesInfo().find((name) => name !== 'Immediate');
  if (busy !== undefined || odd !== '' || state() !== quiet) {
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
  if (name === 'exit') say(`last ${String(left ?? process.exitCode ?? args[0])} ${odd || 'an uncaught error'}`);
  return heard;
}) as typeof process.emit;

function end(): void {
  if (!over) process.exitCode = 13; // an `await` at the top that nothing will ever answer
  if (left !== null) for (const { real, set } of builtins.values()) set(real);
  const now = state();
  odd ||= !over ? 'unanswered await' : now !== quiet ? `${quiet} -> ${now}` : process.env['TZ'] !== zone ? 'changed TZ' : touched();
  const { heapUsed, external } = process.memoryUsage();
  if (heapUsed + external > MAX_BYTES) odd ||= 'too much memory';
  if (odd !== '') return; // and Node ends this process
  const code = left ?? Number(process.exitCode ?? 0);
  for (const fd of [0, 1, 2] as const) aim(fd, '/dev/null');
  say(`done ${String(code)}`);
  next();
}

const timer = setTimeout(() => undefined), soon = setImmediate(() => undefined);
clearTimeout(timer);
clearImmediate(soon);
for (const name of ['pid', 'stdin', 'getBuiltinModule', 'setUncaughtExceptionCaptureCallback'] as const) notice(process, name, last);
notice(AbortSignal, 'timeout', last);
notice(v8, 'setFlagsFromString', last);
notice(asyncHooks, 'createHook', last);
notice(loader, 'createRequire', last);
for (const name of ['registerHooks', 'register'] as const) notice(loader, name, refuse);
for (const on of [
  ...[Socket, Server, ChildProcess, Worker, dgram.Socket, MessagePort].map((kind) => kind.prototype), Object.getPrototypeOf(timer),
] as { unref(): unknown }[]) if (Object.hasOwn(on, 'unref')) notice(on, 'unref', last);
// Such an immediate runs only if something else keeps Node going, and here something does (see `start`).
notice(Object.getPrototypeOf(soon) as { unref(): unknown }, 'unref', refuse);
// What Node keeps where nobody can look, and the only ways to set it.
for (const [on, names] of [
  [fs, ['watch', 'watchFile']], [dns, ['setServers', 'setDefaultResultOrder']], [dns.promises, ['setServers', 'setDefaultResultOrder']],
  [http, ['setMaxIdleHTTPParsers']],
  [net, ['setDefaultAutoSelectFamily', 'setDefaultAutoSelectFamilyAttemptTimeout']], [crypto, ['setEngine', 'setFips']],
  [nodeModule('node:tls') ?? {}, ['setDefaultCACertificates']], [nodeModule('node:diagnostics_channel') ?? {}, ['subscribe', 'channel', 'tracingChannel']],
] as readonly (readonly [Thing, readonly string[]])[]) for (const name of names) if (Object.hasOwn(on, name)) notice(on as Record<string, unknown>, name, last);
// Node warns only once, and this file has used it: said here for the program, which would hear it in a new process.
notice(loader, 'stripTypeScriptTypes', (name) => {
  if (odd !== name) process.emitWarning(`${name} is an experimental feature and might change at any time`, 'ExperimentalWarning');
  last(name);
});
for (const name of ['Module', 'SourceTextModule', 'SyntheticModule']) Reflect.deleteProperty(vm, name); // there only by the flag that this was started with
quietly(() => new SourceTextModule(stripTypeScriptTypes(''))); // the first of its kind is slow, and only that one warns
process.execArgv = [];
const outputs = [process.stdout, process.stderr];
// With its first pipe Node opens /dev/null and keeps it. Better now than in a call, where it would look like a file that was left open.
await new Promise<void>((closed) => { new Socket({ fd: openSync(join(folder, 'said'), constants.O_RDWR) }).once('close', () => { closed(); }).destroy(); });
process.on('beforeExit', end);
notice(loader, 'syncBuiltinESMExports', refuse);
for (const one of [
  globalThis, process, console, Buffer, EventEmitter, Readable, inspect.defaultOptions, ...outputs,
  // Every global with a value; one that Node loads at the first look changes by that look, and that is seen on globalThis.
  ...Reflect.ownKeys(globalThis).map((key): unknown => Object.getOwnPropertyDescriptor(globalThis, key)?.value).filter(isThing),
  ...Object.getOwnPropertyNames(Intl).map((name): unknown => Reflect.get(Intl, name)).filter(isThing),
  // What no global leads to: the class behind Uint8Array and its kin, and what iterators and async functions are made of.
  Object.getPrototypeOf(Uint8Array) as Thing, ...[[].values(), new Map().keys(), new Set().keys(), ''.matchAll(/./g), (function* () { /* none */ })(),
    (async function* () { /* none */ })(), async () => undefined].flatMap((x) => {
    const near = Object.getPrototypeOf(x) as Thing;
    return [near, Object.getPrototypeOf(near) as Thing];
  }),
]) {
  things.add(one);
  if ('prototype' in one && typeof one.prototype === 'object' && one.prototype !== null) things.add(one.prototype);
}
// At the first look at some names Node loads what it had put off, and that makes new ones: look now, not in a call.
builtin('process');
[...things].map(snapshot);
watched = [...things].map(snapshot);
const quiet = state();
writeFileSync(join(folder, 'pid'), String(pid));
writeFileSync(`${folder}.idle`, '');
next();
