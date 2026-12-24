// ready.mjs, the first --require in every node of a recorded run (an --import does not reach every worker). It tells the recorder that node
// has started itself (until then it reads the wall clock and random bytes for its own use), and what the test's own code looks at that no
// system call shows. It speaks by asking for a path under /.proved-skip/. What it cannot watch counts as looked at.
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import threads from 'node:worker_threads';

const exists = fs.existsSync, said = new Set();
let trying = false, heard = false;
const say = (word) => {
  if (trying) { heard = true; return; }
  if (said.has(word)) return;
  said.add(word);
  exists(`/.proved-skip/${word}`);
};
/** Puts `make(f)` in the place of each named function f of `owner`. One that cannot be replaced is taken for used. */
const replace = (owner, names, word, make) => {
  for (const name of names) {
    const own = owner?.[name];
    if (typeof own !== 'function') continue;
    const put = { value: make(own), writable: true, configurable: true, enumerable: Object.getOwnPropertyDescriptor(owner, name)?.enumerable ?? false };
    if (!Reflect.defineProperty(owner, name, put)) say(word);
  }
};
const mark = (owner, names, word) => {
  replace(owner, names, word, (own) => new Proxy(own, {
    apply(target, self, args) { say(word); return Reflect.apply(target, self, args); },
    construct(target, args, made) { say(word); return Reflect.construct(target, args, made); },
  }));
};

const STARTED = 'clock node (timeOrigin)', CHANCE = 'random node (crypto)', TIMED = 'clock node (times of an open file)';
const origin = performance.timeOrigin;
Object.defineProperty(performance, 'timeOrigin', { configurable: true, get() { say(STARTED); return origin; } });
mark(performance, ['toJSON'], STARTED);
/** Does the code that called the watched thing match? (Two lines down: the first is the watch itself.) Unknown is no. */
const askedBy = (where) => {
  const { stack } = new Error('who asks');
  return typeof stack === 'string' && where.test(stack.split('\n')[3] ?? '');
};
// The process number is another one each time. Node itself reads it to print a warning: only a caller outside node counts.
for (const name of ['pid', 'ppid']) {
  const own = Object.getOwnPropertyDescriptor(process, name), held = own ? Object.defineProperties({}, { [name]: own }) : {};
  const get = () => {
    if (!askedBy(/node:internal\//)) say('process number node');
    return held[name];
  };
  if (!Reflect.defineProperty(process, name, { configurable: true, enumerable: own?.enumerable ?? true, get })) say('process number node');
}
// The pattern library inside node draws a number as it loads, in the parent of every node --test.
const chance = (math) => {
  replace(math, ['random'], 'random node (Math.random)', (own) => new Proxy(own, { apply(target, self, args) {
    if (!askedBy(/node:internal\/deps\/minimatch\//)) say('random node (Math.random)');
    return Reflect.apply(target, self, args);
  } }));
};
chance(Math);
// Another realm has a Math of its own.
replace(vm, ['createContext'], 'random node (another realm)', (own) => new Proxy(own, { apply(target, self, args) {
  const made = Reflect.apply(target, self, args);
  chance(vm.runInContext('Math', made));
  return made;
} }));
mark(vm, ['runInNewContext'], 'random node (another realm)');
mark(vm.Script.prototype, ['runInNewContext'], 'random node (another realm)');
// A worker with an environment of its own may not load this file.
replace(threads, ['Worker'], 'random node (a worker)', (own) => new Proxy(own, { construct(target, args, made) {
  const env = args[1]?.env;
  if (env && typeof env === 'object' && !String(env.NODE_OPTIONS).includes('ready.mjs')) say('random node (a worker)');
  return Reflect.construct(target, args, made);
} }));
mark(os, ['uptime', 'loadavg'], 'clock node (of the machine)');
mark(fs, ['statfs', 'statfsSync'], 'free-disk node');
mark(fs.promises, ['statfs'], 'free-disk node');
// How long it took and how much is in use are other numbers each time. Node times its own tests too: only a caller outside node counts.
const spent = (owner, names) => {
  replace(owner, names, 'elapsed-time node', (own) => new Proxy(own, { apply(target, self, args) {
    if (!askedBy(/node:internal\//)) say('elapsed-time node');
    return Reflect.apply(target, self, args);
  } }));
};
spent(process.hrtime, ['bigint']);
spent(process.memoryUsage, ['rss']);
spent(process, ['hrtime', 'uptime', 'memoryUsage', 'resourceUsage', 'cpuUsage', 'threadCpuUsage', 'availableMemory']);
spent(performance, ['now', 'mark', 'measure', 'eventLoopUtilization', 'timerify']);
mark(crypto, ['randomBytes', 'randomFill', 'randomFillSync', 'randomInt', 'randomUUID', 'pseudoRandomBytes',
  'prng', 'rng', 'generateKeyPair', 'generateKeyPairSync',
  'generateKey', 'generateKeySync', 'generatePrime', 'generatePrimeSync', 'createDiffieHellman', 'createECDH'], CHANCE);
const web = Object.getPrototypeOf(globalThis.crypto);
mark(web, ['getRandomValues', 'randomUUID'], CHANCE);
// This name cannot be replaced. It calls the one just marked; in a node where it does not, it counts as used.
trying = true;
crypto.getRandomValues(new Uint8Array(1));
trying = false;
if (!heard) say(CHANCE);
mark(Object.getPrototypeOf(globalThis.crypto.subtle), ['generateKey', 'encrypt', 'sign'], CHANCE);

// The loader asks for a file's times and uses none; only code that reads them off the answer makes them an input.
const TIMES = [
  'mtime', 'mtimeMs', 'mtimeNs', 'ctime', 'ctimeMs', 'ctimeNs', 'atime', 'atimeMs', 'atimeNs',
  'birthtime', 'birthtimeMs', 'birthtimeNs', 'ino', 'dev', 'nlink', 'blocks', 'rdev', 'blksize'];
/** The whole path that was asked about; null for an open file, whose path is not known here. */
const pathOf = (asked) => {
  if (asked instanceof URL) return resolve(fileURLToPath(asked));
  return typeof asked === 'string' || Buffer.isBuffer(asked) ? resolve(String(asked)) : null;
};
const watched = (stats, asked) => {
  if (!stats || typeof stats !== 'object') return stats;
  const path = pathOf(asked), word = path === null ? TIMED : `M${path}`;
  for (const key of TIMES) {
    if (!(key in stats)) continue;
    const own = Object.getOwnPropertyDescriptor(stats, key), above = Object.getPrototypeOf(stats);
    let set = own?.value;
    Object.defineProperty(stats, key, {
      configurable: true, enumerable: own?.enumerable ?? false,
      get() { say(word); return set ?? Reflect.get(above, key, stats); },
      set(value) { set = value; },
    });
  }
  return stats;
};
replace(fs, ['statSync', 'lstatSync', 'fstatSync'], TIMED, (own) => new Proxy(own, {
  apply: (target, self, args) => watched(Reflect.apply(target, self, args), args[0]),
}));
const later = (own, about) => new Proxy(own, { apply: (target, self, args) => Reflect.apply(target, self, args).then((stats) => watched(stats, about(args))) });
replace(fs, ['stat', 'lstat', 'fstat'], TIMED, (own) => new Proxy(own, { apply(target, self, args) {
  const done = args.at(-1);
  return Reflect.apply(target, self, typeof done === 'function' ? [...args.slice(0, -1), (error, stats) => done(error, watched(stats, args[0]))] : args);
} }));
replace(fs.promises, ['stat', 'lstat'], TIMED, (own) => later(own, ([asked]) => asked));
// The class of an open file is only in reach from one that is open.
let handles = false;
replace(fs.promises, ['open'], TIMED, (own) => new Proxy(own, { apply: (target, self, args) => Reflect.apply(target, self, args).then((handle) => {
  if (!handles) replace(Object.getPrototypeOf(handle), ['stat'], TIMED, (stat) => later(stat, () => null));
  handles = true;
  return handle;
}) }));
mark(fs, ['watch', 'watchFile'], 'clock node (watches files)');
mark(fs.promises, ['watch'], 'clock node (watches files)');
syncBuiltinESMExports();
// The first look at a name server's settings seeds the resolver from the clock and random bytes, even for a server on 127.0.0.1. Have it done now.
dns.getServers();
say('ready');
