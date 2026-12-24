// touch.mjs (--import, in every node of a sealed recording): says which of the recorder's open holes a verifier really touches.
//   C wall clock   R random   T a file's dates, owner or inode   E a program started with a cleaned environment (we put this hook back)
// Once per kind and process, with the first line of code that did it. Known not to be seen: a clock read inside a vm context or a native program.
import cp from 'node:child_process'; import crypto from 'node:crypto'; import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const OUT = process.env.PD_TOUCH, ME = process.env.NODE_OPTIONS, add = fs.appendFileSync, said = new Set();
const say = (k) => { if (said.has(k) || !OUT) return; said.add(k);
  const at = (new Error().stack ?? '').split('\n').slice(2).find((l) => !l.includes('touch.mjs') && !l.includes('node:')) ?? 'node itself';
  add(OUT, `${k}\t${process.argv[1] ?? '-e'}\t${at.trim()}\n`); };
if (OUT) {
  const D = globalThis.Date, now = D.now; D.now = function () { say('C'); return Reflect.apply(now, D, []); };
  globalThis.Date = new Proxy(D, { construct(t, a, n) { if (a.length === 0) say('C'); return Reflect.construct(t, a, n === globalThis.Date ? t : n); }, apply(t, s, a) { say('C'); return Reflect.apply(t, s, a); } });
  const r = Math.random; Math.random = () => { say('R'); return r(); };
  for (const k of ['randomBytes', 'randomUUID', 'randomInt', 'randomFillSync', 'randomFill', 'generateKeyPairSync', 'generateKeyPair']) { const f = crypto[k]; if (typeof f === 'function') Object.defineProperty(crypto, k, { configurable: true, writable: true, enumerable: true, value: Object.assign(function (...a) { say('R'); return Reflect.apply(f, this === undefined ? crypto : this, a); }, f) }); }
  const w = globalThis.crypto; for (const k of ['randomUUID', 'getRandomValues']) { const f = w[k]; Object.defineProperty(w, k, { configurable: true, value: (...a) => { say('R'); return Reflect.apply(f, w, a); } }); }
  const own = /^(atime|mtime|ctime|birthtime)(Ms|Ns)?$|^(ino|uid|gid|dev|nlink)$/;
  const seal = (s) => (s && typeof s === 'object' ? new Proxy(s, { get(t, k) { if (typeof k === 'string' && own.test(k)) say('T'); const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; }, ownKeys(t) { say('T'); return Reflect.ownKeys(t); } }) : s);
  for (const k of ['statSync', 'lstatSync', 'fstatSync']) { const f = fs[k]; fs[k] = Object.assign(function (...a) { return seal(Reflect.apply(f, this, a)); }, f); }
  for (const k of ['stat', 'lstat', 'fstat']) { const f = fs[k]; fs[k] = Object.assign(function (...a) { const c = a.at(-1); if (typeof c === 'function') a[a.length - 1] = (e, s) => c(e, seal(s)); return Reflect.apply(f, this, a); }, f); }
  for (const k of ['stat', 'lstat']) { const f = fs.promises[k]; fs.promises[k] = async function (...a) { return seal(await Reflect.apply(f, this, a)); }; }
  const back = (pairs) => { if (!Array.isArray(pairs) || pairs.some((p) => p.startsWith('PD_TOUCH='))) return pairs; say('E'); return [...pairs.filter((p) => !p.startsWith('NODE_OPTIONS=')), `PD_TOUCH=${OUT}`, `NODE_OPTIONS=${ME} ${(pairs.find((p) => p.startsWith('NODE_OPTIONS=')) ?? '').slice(13)}`.trim()]; };
  const sp = cp.ChildProcess.prototype.spawn; cp.ChildProcess.prototype.spawn = function (o) { if (o?.envPairs) o.envPairs = back(o.envPairs); return Reflect.apply(sp, this, [o]); };
  for (const k of ['spawnSync', 'execFileSync', 'execSync']) { const f = cp[k]; cp[k] = function (...a) { const o = a.find((x) => x && typeof x === 'object' && !Array.isArray(x)); if (o?.env && o.env.PD_TOUCH === undefined) { say('E'); const i = a.indexOf(o); a[i] = { ...o, env: { ...o.env, PD_TOUCH: OUT, NODE_OPTIONS: `${ME} ${o.env.NODE_OPTIONS ?? ''}`.trim() } }; } return Reflect.apply(f, this, a); }; }
  syncBuiltinESMExports();
}
