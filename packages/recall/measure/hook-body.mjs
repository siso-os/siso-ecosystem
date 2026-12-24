// Preloaded into one test file's process (RECALL_MODE=time|record). Every program that process starts is written down as one line of
// $RECALL_OUT: what it was, how long it took, how it ended, and, when recorded, its inputs with their states and what it left behind.
import cp from 'node:child_process'; import crypto from 'node:crypto'; import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { join, resolve, dirname } from 'node:path';
import { readTrace, stateOf } from './inputs.ts';
const { RECALL_MODE: mode, RECALL_OUT: outFile, RECALL_REC: rec, RECALL_SALT: salt, RECALL_FILE: testFile } = process.env; for (const k of Object.keys(process.env)) if (k.startsWith('RECALL_')) delete process.env[k];
const raw = { ...fs }, now = performance.now.bind(performance), exists = fs.existsSync, read = fs.readFileSync, HERE = import.meta.dirname, READY = `--import=${HERE}/ready.mjs`;
const sha = (b) => crypto.hash('sha256', b).slice(0, 20), hid = (b) => sha(`${salt}\0${b}`), say = (o) => raw.appendFileSync(outFile, `${JSON.stringify(o)}\n`);
// Temporary names: the same ones every time this test file runs, so nothing has to be put back into an answer.
const stable = [], nth = new Map();
const steady = (prefix) => { const n = (nth.get(prefix) ?? 0) + 1; nth.set(prefix, n); return `${prefix}${crypto.hash('sha256', `${testFile}\0${prefix}\0${n}`, 'base64url').replace(/[-_]/g, 'x').slice(0, 6)}`; };
if (mode === 'record') {
  const make = (p) => { for (;;) { const d = steady(String(p)); try { raw.mkdirSync(d, { mode: 0o700 }); stable.push(d); return d; } catch (e) { if (e.code !== 'EEXIST') throw e; } } };
  const real = { a: fs.mkdtempSync, b: fs.mkdtemp, c: fs.promises.mkdtemp };
  fs.mkdtempSync = (p, o) => typeof p === 'string' && !o ? make(p) : real.a(p, o);
  fs.mkdtemp = (p, o, cb = o) => { if (typeof p !== 'string') return real.b(p, o, cb); let d, e = null; try { d = make(p); } catch (x) { e = x; } process.nextTick(cb, e, d); };
  fs.promises.mkdtemp = async (p, o) => typeof p === 'string' && !o ? make(p) : real.c(p, o);
}
let count = 0; const memo = new Map(), WORK = `${outFile}.d`; raw.mkdirSync(WORK, { recursive: true });
const hashFile = (p) => { const s = raw.statSync(p), k = `${p} ${s.size} ${s.mtimeMs} ${s.ctimeMs} ${s.ino}`; let v = memo.get(k); if (!v) memo.set(k, v = s.size > 512 << 20 ? null : sha(read(p))); return v; };
const state = (i, run) => { // LE4's stateOf, with the bytes of a file remembered by its stamp
  if (i[0] === 'O' || i[0] === 'X' || i[0] === 'I') { try { const s = raw.statSync(i[1], { throwIfNoEntry: false }); if (s?.isFile() && !/^\/(proc|sys)\//.test(i[1])) { const r = raw.realpathSync(i[1]); return `f${(s.mode & 0o7777).toString(8)}:${s.uid}:${hashFile(i[1])}${r === i[1] ? '' : `>${r}`}`; } } catch { return null; } }
  const v = stateOf(i, run); return v === null ? null : i[0] === 'V' ? hid(v) : v.length > 90 ? sha(v) : v; };
function left(p, depth = 0) { // what is at a path the program wrote, now
  try { const s = raw.lstatSync(p, { throwIfNoEntry: false }); if (!s) return [[p, '-', 0]]; const m = (s.mode & 0o7777).toString(8);
    if (s.isSymbolicLink()) return [[p, `l>${raw.readlinkSync(p)}`, 0]]; if (s.isFile()) return [[p, `f${m}:${s.size > 64 << 20 ? 'big' : sha(read(p))}`, s.size]];
    if (s.isDirectory()) return [[p, `d${m}`, 0], ...(depth < 40 ? raw.readdirSync(p).toSorted().flatMap((n) => left(join(p, n), depth + 1)) : [])]; return [[p, 'other', 0]]; } catch (e) { return [[p, `!${e.code}`, 0]]; } }
const kinds = (stdio) => (Array.isArray(stdio) ? stdio : [stdio, stdio, stdio]).map((x) => typeof x === 'string' ? x : x === null || x === undefined ? 'pipe' : typeof x === 'number' ? 'fd' : x.type ?? 'stream');
const envOf = (pairs) => { const e = {}; for (const l of pairs ?? []) { const at = l.indexOf('=', 1); if (!(l.slice(0, at) in e)) e[l.slice(0, at)] = l.slice(at + 1); } return e; };
const found = (file, env, cwd) => { if (file.includes('/')) return exists(resolve(cwd, file)) ? file : null; for (const d of (env.PATH ?? '/bin:/usr/bin').split(':')) { const p = join(d || '.', file); try { raw.accessSync(resolve(cwd, p), fs.constants.X_OK); if (raw.statSync(resolve(cwd, p)).isFile()) return file; } catch { } } return null; };
/** Before the start: the line's first half, and the options the recorder is started with. */
function begin(o, how) {
  const id = ++count, env = envOf(o.envPairs ?? Object.entries(process.env).map(([k, v]) => `${k}=${v}`)), cwd = resolve(o.cwd ? String(o.cwd) : process.cwd()), args = o.args ?? [];
  const e = { id, how, file: o.file, args: args.map(String), cwd, io: kinds(o.stdio), detached: Boolean(o.detached) }, there = found(o.file, env, cwd);
  if (mode === 'record') {
    if (there && args[0] === o.file) {
      const at = `${WORK}/${id}`; raw.mkdirSync(at, { recursive: true }); e.at = at;
      const list = (o.envPairs ?? Object.entries(env).map(([k, v]) => `${k}=${v}`)).filter((l) => !l.startsWith('NODE_OPTIONS=')), was = env.NODE_OPTIONS;
      o.envPairs = [...list, `NODE_OPTIONS=${was ? `${was} ` : ''}${READY}`, `REC_BEFORE=${at}`]; o.args = ['rec', `${at}/trace`, o.file, ...args.slice(1)]; o.file = rec; e.env = env;
    } else e.un = there ? 'argv0' : 'no such program';
  }
  return e;
}
function finish(e, more) {
  const { at, env, ...rest } = e; Object.assign(rest, more);
  if (at) { const t0 = now(); try {
    const text = read(`${at}/trace`, 'utf8'), run = { sealed: false, env, command: [e.file, ...e.args.slice(1)] }, old = new Map(), dirs = new Map(), wrote = new Map(), seen = new Map(), M = []; const keep = [];
    for (const l of text.split('\n')) { const [k, st, p] = l.split('\t'); if (p === undefined || (env.NODE_COMPILE_CACHE && p.startsWith(env.NODE_COMPILE_CACHE))) continue; if (k === 'Z') { old.set(resolve(p), sha(read(`${at}/${st}`))); continue; } if (k === 'Y') { dirs.set(resolve(p), sha(read(`${at}/${st}`, 'latin1').split('\0').toSorted().join('\0'))); continue; }
      if (k === 'M') { M.push(resolve(p)); continue; } if (k === 'U') { rest.cpu = Number(p); } keep.push(l); if ('OSLAXDIWK'.includes(k)) { const q = resolve(p); if (k === 'W') wrote.set(q, st); if (!seen.has(q)) seen.set(q, st); } }
    const { inputs, lost } = readTrace(keep.join('\n'), run); const mineNow = (p) => { for (let d = p; d !== '/'; d = dirname(d)) if (wrote.has(d)) return true; return false; };
    rest.lost = lost; rest.in = inputs.map((i) => { const [k, p] = i; if (k === 'H' || k === 'V') return [k, p, state(i, run)];
      if ((k === 'D' || k === 'O') && dirs.has(p)) return [k, p, `d:${dirs.get(p)}`]; if (mineNow(p)) { const st = seen.get(p) ?? '?'; return [k, p, st === '-' ? '-' : `${st.split(':').slice(0, 3).join(':')}:${old.get(p) ?? ''}`]; }
      if ((k === 'D' || k === 'O') && raw.statSync(p, { throwIfNoEntry: false })?.isDirectory()) return [k, p, `d:${sha([...raw.readdirSync(p, { withFileTypes: true }).map((x) => `${x.isFile() ? 'f' : x.isDirectory() ? 'd' : x.isSymbolicLink() ? 'l' : 'o'}${x.name}`), ''].toSorted().join('\0'))}`];
      return [k, p, state(i, run)]; });
    rest.M = M; rest.in.push(['V', 'cwd', e.cwd]);
    const tops = [...wrote.keys()].filter((p) => !p.startsWith('/dev/') && !p.startsWith('/proc/')).toSorted(), out = new Map(); for (const p of tops) if (!out.has(p)) for (const [q, s, n] of left(p)) out.set(q, [s, n]);
    rest.left = [...out].map(([p, [s, n]]) => [p, s, n]);
  } catch (x) { rest.lost = [...rest.lost ?? [], `the hook failed: ${x.message}`]; } raw.rmSync(at, { recursive: true, force: true }); rest.look = Math.round(now() - t0); }
  say(rest);
}
const b = process.binding('spawn_sync'), spawnSync = b.spawn;
b.spawn = function (o) { const q = { ...o }, e = begin(q, 'sync'), input = o.stdio?.[0]?.input; const t = now(), r = spawnSync.call(b, q), ms = now() - t;
  finish(e, { ms, code: r.status, signal: r.signal, error: r.error, stdin: input ? sha(input) : '', o1: r.output?.[1] ? sha(r.output[1]) : '', o2: r.output?.[2] ? sha(r.output[2]) : '', size: (r.output?.[1]?.length ?? 0) + (r.output?.[2]?.length ?? 0) }); return r; };
const proto = cp.ChildProcess.prototype, start = proto.spawn;
proto.spawn = function (o) { const q = { ...o }, ipc = (o.envPairs ?? []).some((l) => l.startsWith('NODE_CHANNEL_FD=')) || kinds(o.stdio).includes('ipc'), e = begin(q, ipc ? 'ipc' : 'async'); if (q.file !== o.file) { o = Object.assign(Object.create(Object.getPrototypeOf(o)), o, q); }
  const t = now(), h = [crypto.createHash('sha256'), crypto.createHash('sha256'), crypto.createHash('sha256')]; let sent = 0, ended = false, size = 0, killed = false; const r = start.call(this, o); if (r) { say({ id: e.id, failed: r }); return r; }
  if (e.at) { this.spawnfile = e.file; this.spawnargs = e.args; } say({ id: e.id, started: [e.file, ...e.args.slice(1)].slice(0, 6), how: e.how });
  for (const [i, s] of [[1, this.stdout], [2, this.stderr]]) if (s) { const push = s.push; s.push = function (c, enc) { if (c) { h[i].update(c); size += c.length; } return push.call(s, c, enc); }; }
  if (this.stdin) { const s = this.stdin, w = s.write, en = s.end; s.write = function (c, ...a) { if (c) { h[0].update(c); sent += c.length; } return w.call(s, c, ...a); }; s.end = function (c, ...a) { ended = true; if (c && typeof c !== 'function') { h[0].update(c); sent += c.length; } return en.call(s, c, ...a); }; }
  const kill = this.kill; this.kill = function (sig) { if (sig !== 0) killed = true; return kill.call(this, sig); };
  this.once('exit', (code, signal) => { const ms = now() - t; finish(e, { ms, code, signal, killed, stdin: sent ? h[0].copy().digest('hex').slice(0, 20) : '', ended, open: Boolean(this.stdin) }); });
  this.once('close', () => say({ id: e.id, o1: h[1].digest('hex').slice(0, 20), o2: h[2].digest('hex').slice(0, 20), size })); return r; };
syncBuiltinESMExports(); const T0 = now(); process.on('exit', (code) => say({ test: testFile, ms: now() - T0, code }));
