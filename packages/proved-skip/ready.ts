// ready.ts, built once into the store as ready.mjs (shadow.ts): the first --require in every node of a recorded run (an --import does not
// reach every worker). It tells the recorder that node
// has started itself (until then it reads the wall clock and random bytes for its own use), and what the test's own code looks at that no
// system call shows. It speaks by asking for a path under /.proved-skip/. What it cannot watch counts as looked at.
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import threads from 'node:worker_threads';

/** Any function of node's: what goes in and comes out is passed on as it is. */
type Fn = (...args: unknown[]) => unknown;
/** What holds functions: one of node's modules, a class or an instance; whatever Reflect can look into. */
type Owner = Parameters<typeof Reflect.get>[0];
const isFn = (x: unknown): x is Fn => typeof x === 'function';
const exists = fs.existsSync, said = new Set<string>();
let trying = false, heard = false;
const say = (word: string): void => {
  if (trying) { heard = true; return; }
  if (said.has(word)) return;
  said.add(word);
  exists(`/.proved-skip/${word}`);
};
/** Puts `make(f)` in the place of each named function f of `owner`. One that cannot be replaced is taken for used. */
const replace = (owner: Owner, names: readonly string[], word: string, make: (own: Fn) => Fn): void => {
  for (const name of names) {
    const own: unknown = Reflect.get(owner, name);
    if (!isFn(own)) continue;
    const put = { value: make(own), writable: true, configurable: true, enumerable: Object.getOwnPropertyDescriptor(owner, name)?.enumerable ?? false };
    if (!Reflect.defineProperty(owner, name, put)) say(word);
  }
};
const mark = (owner: Owner, names: readonly string[], word: string): void => {
  replace(owner, names, word, (own) => new Proxy(own, {
    apply(target, self, args) { say(word); return Reflect.apply(target, self, args); },
    construct(target, args, made): Owner { say(word); return Object(Reflect.construct(target, args, made)); },
  }));
};

/** In a fixed world the recorder says what to draw from, as the end of a link that is not there. '' in the real one: then drawing is said. */
const SEED = ((): string => { try { return fs.readlinkSync('/.proved-skip/seed'); } catch { return ''; } })();
const hash = crypto.createHash;
let drawn = 0;
/** The next bytes of this thread's own row. */
const draw = (n: number): Buffer => {
  const parts: Buffer[] = [];
  for (let i = 0; i < n; i += 32) parts.push(hash('sha256').update(`${SEED} ${String(++drawn)}`).digest());
  return Buffer.concat(parts).subarray(0, n);
};
const fraction = (): number => draw(8).readUIntBE(0, 6) / 2 ** 48;
const STARTED = 'clock node (timeOrigin)', CHANCE = 'random node (crypto)', TIMED = 'clock node (times of an open file)';
const origin = performance.timeOrigin;
Object.defineProperty(performance, 'timeOrigin', { configurable: true, get(): number { if (SEED === '') say(STARTED); return origin; } });
mark(performance, ['toJSON'], STARTED);
/** Does the code that called the watched thing match? (Two lines down: the first is the watch itself.) Unknown is no. */
const askedBy = (where: RegExp): boolean => {
  const { stack } = new Error('who asks');
  return typeof stack === 'string' && where.test(stack.split('\n')[3] ?? '');
};
// The process number is another one each time. Node itself reads it to print a warning: only a caller outside node counts.
for (const name of ['pid', 'ppid']) {
  const own = Object.getOwnPropertyDescriptor(process, name), held = Object.defineProperties({}, own ? { [name]: own } : {});
  const get = (): unknown => {
    if (!askedBy(/node:internal\//)) say('process number node');
    return Reflect.get(held, name);
  };
  if (!Reflect.defineProperty(process, name, { configurable: true, enumerable: own?.enumerable ?? true, get })) say('process number node');
}
// The pattern library inside node draws a number as it loads, in the parent of every node --test.
const chance = (math: Owner): void => {
  if (SEED !== '') { replace(math, ['random'], 'random node (Math.random)', (own) => new Proxy(own, { apply: fraction })); return; }
  replace(math, ['random'], 'random node (Math.random)', (own) => new Proxy(own, { apply(target, self, args) {
    if (!askedBy(/node:internal\/deps\/minimatch\//)) say('random node (Math.random)');
    return Reflect.apply(target, self, args);
  } }));
};
chance(Math);
// Another realm has a Math of its own.
replace(vm, ['createContext'], 'random node (another realm)', (own) => new Proxy(own, { apply(target, self, args) {
  const made = Reflect.apply(target, self, args) as vm.Context;
  chance(Object(vm.runInContext('Math', made)));
  return made;
} }));
mark(vm, ['runInNewContext'], 'random node (another realm)');
mark(vm.Script.prototype, ['runInNewContext'], 'random node (another realm)');
// A worker with an environment of its own may not load this file.
replace(threads, ['Worker'], 'random node (a worker)', (own) => new Proxy(own, { construct(target, args, made): Owner {
  const env: unknown = Reflect.get(Object(args[1]), 'env');
  if (env !== null && typeof env === 'object' && !String(Reflect.get(env, 'NODE_OPTIONS')).includes('ready.mjs')) say('random node (a worker)');
  return Object(Reflect.construct(target, args, made));
} }));
mark(os, ['uptime', 'loadavg'], 'clock node (of the machine)');
mark(fs, ['statfs', 'statfsSync'], 'free-disk node');
mark(fs.promises, ['statfs'], 'free-disk node');
// How long it took and how much is in use are other numbers each time. Node times its own tests too: only a caller outside node counts.
const spent = (owner: Owner, names: readonly string[]): void => {
  replace(owner, names, 'elapsed-time node', (own) => new Proxy(own, { apply(target, self, args) {
    if (!askedBy(/node:internal\//)) say('elapsed-time node');
    return Reflect.apply(target, self, args);
  } }));
};
spent(process.hrtime, ['bigint']);
spent(process.memoryUsage, ['rss']);
spent(process, ['hrtime', 'uptime', 'memoryUsage', 'resourceUsage', 'cpuUsage', 'threadCpuUsage', 'availableMemory']);
spent(performance, ['now', 'mark', 'measure', 'eventLoopUtilization', 'timerify']);
const web: Owner = Object(Object.getPrototypeOf(globalThis.crypto));
/** What node draws, drawn from the row instead. `own` runs first, so that wrong arguments fail as they do in node; a callback is still called later. */
const drawFrom = (owner: Owner, names: readonly string[], put: (made: unknown, args: readonly unknown[]) => unknown): void => {
  if (SEED === '') { mark(owner, names, CHANCE); return; }
  replace(owner, names, CHANCE, (own) => new Proxy(own, { apply(target, self, args) {
    heard = true;
    const done: unknown = args.at(-1);
    if (!isFn(done)) return put(Reflect.apply(target, self, args), args);
    const given = args.slice(0, -1), from = drawn; // the place in the row is taken now, not when the callback comes
    drawn += 1 << 20;
    return Reflect.apply(target, self, [...given, (error: unknown, made: unknown) => {
      if (error !== null && error !== undefined) { done(error); return; }
      const at = drawn;
      drawn = from;
      const value = put(made, given);
      drawn = at;
      done(null, value);
    }]);
  } }));
};
/** Fills what was asked for; `from` and `size` count elements, as in node. */
const fill = (to: unknown, from: unknown = 0, size?: unknown): unknown => {
  const view = ArrayBuffer.isView(to) ? to : null;
  const all = view === null ? Buffer.from(to as ArrayBuffer) : Buffer.from(view.buffer, view.byteOffset, view.byteLength);
  const each = Number(Reflect.get(Object(to), 'BYTES_PER_ELEMENT') ?? 1), start = Number(from) * each;
  const part = all.subarray(start, size === undefined ? all.length : start + Number(size) * each);
  part.set(draw(part.length));
  return to;
};
const uuid = (): string => {
  const b = draw(16);
  b.writeUInt8(b.readUInt8(6) & 0x0f | 0x40, 6);
  b.writeUInt8(b.readUInt8(8) & 0x3f | 0x80, 8);
  return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
};
drawFrom(crypto, ['randomBytes', 'pseudoRandomBytes', 'prng', 'rng'], (made) => fill(made));
drawFrom(crypto, ['randomFill', 'randomFillSync'], (_, [to, from, size]) => fill(to, from, size));
drawFrom(crypto, ['randomInt'], (_, [a, b]) => {
  const [low, high] = b === undefined ? [0, Number(a)] : [Number(a), Number(b)];
  return low + Math.floor(fraction() * (high - low));
});
drawFrom(crypto, ['randomUUID'], uuid);
drawFrom(web, ['randomUUID'], uuid);
drawFrom(web, ['getRandomValues'], (_, [to]) => fill(to));
mark(crypto, ['randomUUIDv7', 'encapsulate', 'generateKeyPair', 'generateKeyPairSync',
  'generateKey', 'generateKeySync', 'generatePrime', 'generatePrimeSync', 'createDiffieHellman', 'createECDH'], CHANCE);
// This name cannot be replaced. It calls the one just marked; in a node where it does not, it counts as used.
trying = true;
heard = false;
crypto.getRandomValues(new Uint8Array(1));
trying = false;
if (!heard) say(CHANCE);
mark(Object(Object.getPrototypeOf(globalThis.crypto.subtle)), ['generateKey', 'encrypt', 'sign'], CHANCE);

// The loader asks for a file's times and uses none; only code that reads them off the answer makes them an input.
const TIMES = [
  'mtime', 'mtimeMs', 'mtimeNs', 'ctime', 'ctimeMs', 'ctimeNs', 'atime', 'atimeMs', 'atimeNs',
  'birthtime', 'birthtimeMs', 'birthtimeNs', 'ino', 'dev', 'nlink', 'blocks', 'rdev', 'blksize'];
/** The whole path that was asked about; null for an open file, whose path is not known here. */
const pathOf = (asked: unknown): string | null => {
  if (asked instanceof URL) return resolve(fileURLToPath(asked));
  return typeof asked === 'string' || Buffer.isBuffer(asked) ? resolve(String(asked)) : null;
};
const watched = (stats: unknown, asked: unknown): unknown => {
  if (stats === null || typeof stats !== 'object') return stats;
  const above: unknown = Object.getPrototypeOf(stats);
  const path = pathOf(asked), word = path === null ? TIMED : `M${path}`;
  for (const key of TIMES) {
    if (!(key in stats)) continue;
    const own = Object.getOwnPropertyDescriptor(stats, key);
    let set: unknown = own?.value;
    Object.defineProperty(stats, key, {
      configurable: true, enumerable: own?.enumerable ?? false,
      get(): unknown { say(word); return set ?? Reflect.get(Object(above), key, stats); },
      set(value: unknown): void { set = value; },
    });
  }
  return stats;
};
replace(fs, ['statSync', 'lstatSync', 'fstatSync'], TIMED, (own) => new Proxy(own, {
  apply: (target, self, args) => watched(Reflect.apply(target, self, args), args[0]),
}));
const later = (own: Fn, about: (args: readonly unknown[]) => unknown): Fn => new Proxy(own, {
  apply: async (target, self, args: unknown[]) => watched(await Reflect.apply(target, self, args), about(args)),
});
replace(fs, ['stat', 'lstat', 'fstat'], TIMED, (own) => new Proxy(own, { apply(target, self, args) {
  const done: unknown = args.at(-1);
  return Reflect.apply(target, self, isFn(done) ? [...args.slice(0, -1), (error: unknown, stats: unknown) => done(error, watched(stats, args[0]))] : args);
} }));
replace(fs.promises, ['stat', 'lstat'], TIMED, (own) => later(own, ([asked]) => asked));
// The class of an open file is only in reach from one that is open.
let handles = false;
replace(fs.promises, ['open'], TIMED, (own) => new Proxy(own, { async apply(target, self, args): Promise<FileHandle> {
  const handle = await Reflect.apply(target, self, args) as FileHandle;
  if (!handles) replace(Object(Object.getPrototypeOf(handle)), ['stat'], TIMED, (stat) => later(stat, () => null));
  handles = true;
  return handle;
} }));
mark(fs, ['watch', 'watchFile'], 'clock node (watches files)');
mark(fs.promises, ['watch'], 'clock node (watches files)');
syncBuiltinESMExports();
// The first look at a name server's settings seeds the resolver from the clock and random bytes, even for a server on 127.0.0.1. Have it done now.
dns.getServers();
say('ready');
