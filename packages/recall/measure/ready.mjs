// ready.mjs, imported first in every node of a recorded run. It tells the recorder that node has started itself (until then it reads the wall clock
// and random bytes for its own use), and what the test's own code looks at that no system call shows. It speaks by asking for a path under /.proved-skip/.
import fs from 'node:fs'; import os from 'node:os'; import crypto from 'node:crypto'; import dns from 'node:dns'; import { syncBuiltinESMExports } from 'node:module'; import { resolve } from 'node:path'; import { fileURLToPath } from 'node:url';
const exists = fs.existsSync, said = new Set(), say = (w) => { if (!said.has(w)) { said.add(w); exists(`/.proved-skip/${w}`); } };
const origin = performance.timeOrigin; Object.defineProperty(performance, 'timeOrigin', { configurable: true, get() { say('clock node (timeOrigin)'); return origin; } });
const json = performance.toJSON; performance.toJSON = function () { say('clock node (timeOrigin)'); return Reflect.apply(json, this, []); };
Math.random = new Proxy(Math.random, { apply(f, t, a) { say('random node (Math.random)'); return Reflect.apply(f, t, a); } });
const mark = (o, names, w) => { for (const n of names) if (typeof o?.[n] === 'function') { try { o[n] = new Proxy(o[n], { apply(f, t, a) { say(w); return Reflect.apply(f, t, a); }, construct(f, a, nt) { say(w); return Reflect.construct(f, a, nt); } }); } catch { } } };
mark(crypto, ['randomBytes', 'randomFill', 'randomFillSync', 'randomInt', 'randomUUID', 'pseudoRandomBytes', 'prng', 'rng', 'generateKeyPair', 'generateKeyPairSync', 'generateKey', 'generateKeySync', 'generatePrime', 'generatePrimeSync', 'createDiffieHellman', 'createECDH', 'getRandomValues'], 'random node (crypto)');
mark(Object.getPrototypeOf(globalThis.crypto), ['getRandomValues', 'randomUUID'], 'random node (crypto)'); mark(Object.getPrototypeOf(globalThis.crypto.subtle), ['generateKey', 'encrypt', 'sign'], 'random node (crypto)');
// The loader asks for a file's times and uses none; only code that reads them off the answer makes them an input.
const TIMES = ['mtime', 'mtimeMs', 'mtimeNs', 'ctime', 'ctimeMs', 'ctimeNs', 'atime', 'atimeMs', 'atimeNs', 'birthtime', 'birthtimeMs', 'birthtimeNs', 'ino', 'dev', 'nlink', 'blocks', 'rdev', 'blksize'];
const watched = (st, p) => { if (!st || typeof st !== 'object') return st; let path; try { path = typeof p === 'number' || typeof p === 'object' && !(p instanceof URL) && !Buffer.isBuffer(p) ? null : resolve(p instanceof URL ? fileURLToPath(p) : String(p)); } catch { path = null; }
  for (const k of TIMES) { let v; const d = Object.getOwnPropertyDescriptor(st, k), up = d ? null : k in st; if (!d && !up) continue; const get = () => d && 'value' in d ? v ?? d.value : Reflect.get(Object.getPrototypeOf(st), k, st);
    Object.defineProperty(st, k, { configurable: true, enumerable: d?.enumerable ?? false, get() { say(path === null ? 'clock node (times of an open file)' : `M${path}`); return get(); }, set(x) { v = x; } }); } return st; };
const sync = (o, n) => { const f = o[n]; if (typeof f === 'function') o[n] = new Proxy(f, { apply(f, t, a) { return watched(Reflect.apply(f, t, a), a[0]); } }); };
const back = (o, n) => { const f = o[n]; if (typeof f === 'function') o[n] = new Proxy(f, { apply(f, t, a) { const cb = a.at(-1); if (typeof cb === 'function') a = [...a.slice(0, -1), function (e, st) { return Reflect.apply(cb, this, [e, watched(st, a[0])]); }]; return Reflect.apply(f, t, a); } }); };
const soon = (o, n) => { const f = o[n]; if (typeof f === 'function') o[n] = new Proxy(f, { apply(f, t, a) { return Reflect.apply(f, t, a).then((st) => watched(st, a[0])); } }); };
for (const n of ['statSync', 'lstatSync', 'fstatSync']) sync(fs, n); for (const n of ['stat', 'lstat', 'fstat']) back(fs, n); for (const n of ['stat', 'lstat']) soon(fs.promises, n);
mark(fs, ['watch', 'watchFile'], 'clock node (watches files)'); syncBuiltinESMExports();
// The first look at a name server's settings seeds the resolver from the clock and random bytes, even for a server on 127.0.0.1. Have it done now.
// What else differs from run to run and shows in no call: its own number, how long it has run, how much is in use.
for (const [o, k, w] of [[process, 'pid', 'number'], [process, 'ppid', 'number']]) { const v = Object.getOwnPropertyDescriptor(o, k), get = () => v.get ? Reflect.apply(v.get, o, []) : v.value; Object.defineProperty(o, k, { configurable: true, enumerable: true, get() { say(`${w} node (${k})`); return get(); } }); }
const big = process.hrtime.bigint; mark(process, ['hrtime', 'uptime', 'memoryUsage', 'resourceUsage', 'cpuUsage', 'availableMemory', 'constrainedMemory'], 'elapsed node (process)');
process.hrtime.bigint = () => { say('elapsed node (process)'); return Reflect.apply(big, process, []); };
{ const n = performance.now; performance.now = () => { say('elapsed node (performance.now)'); return Reflect.apply(n, performance, []); }; }
mark(os, ['uptime', 'loadavg', 'freemem', 'networkInterfaces'], 'elapsed node (os)'); mark(fs, ['statfs', 'statfsSync'], 'free disk node'); mark(fs.promises, ['statfs'], 'free disk node'); syncBuiltinESMExports();
dns.getServers(); say('ready');
