// Observed-input recorder for the strict test cache (observed-cas.ts), the Bazel/Buck2 "observed inputs" idea in pure JS: it
// runs the same on Linux and macOS and needs no kernel tracer. Load it into every process of a cached run with
// NODE_OPTIONS=--import=<this file> and SISO_OBS_DIR set (observerEnv in observed-cas.ts builds that environment).
// In a process that runs test code it records, at the moment each happens, one JSON line per new fact in <dir>/<pid>.jsonl:
//   - every module loaded and every fs read, stat, existence check, listing and glob, with the digest of what it saw then;
//     every fs write, rename, delete and mkdir; every mkdtemp root (the test's own scratch, never keyed);
//   - every process.env name read, and whether the environment was enumerated as a whole;
//   - every child process: a node child that keeps this hook is counted and must leave a log of its own; a shell, any other
//     program, a node child with the hook stripped or a worker thread is something it cannot follow, and taints the run;
//   - every socket connect and listen and every DNS lookup; a UDP socket that other machines can reach taints the run.
// It only watches: it never blocks or changes what the test does. The log is written through before the call that produced a
// fact returns, so a process killed at any point has logged every input its code could have used.
// Which files a process observes for: SISO_OBS_FILES when set (a descendant, or a runner that names them); otherwise a process
// run with a test file as its script, or a `node --test --test-isolation=none` chunk (every file it runs). A `node --test`
// orchestrator records nothing.
import cp from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import wt from 'node:worker_threads';
import { OBS_DIR_ENV, OBS_FILES_ENV, digestOf, realIo, sha256 } from './observed-digest.ts';
import type { DigestIo } from './observed-digest.ts';

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const HOOK_NAME = 'observe-hook';
/** Bytes the test's own call returned are hashed as they are up to this size; past it the file is read again once. */
const HASHED_AS_READ = 256 * 1024;

const dir = process.env[OBS_DIR_ENV];
const inherited = process.env[OBS_FILES_ENV];
const isTestRunner = process.execArgv.includes('--test');
const sharedRun = isTestRunner && process.execArgv.some((a) => /^--(?:experimental-)?test-isolation=none$/.test(a));
const abs = (p: string): string => resolve(process.cwd(), p);
const observedFiles = (): string[] | null => {
  if (dir === undefined || dir === '') return null;
  if (inherited !== undefined && inherited !== '') return inherited.split('\n').filter((f) => f !== '');
  if (sharedRun) return process.argv.slice(1).filter((a) => !a.startsWith('-') && TEST_FILE.test(a)).map(abs);
  return !isTestRunner && TEST_FILE.test(process.argv[1] ?? '') ? [abs(process.argv[1] ?? '')] : null;
};
const files = observedFiles();

interface Seen { readonly bytes?: Buffer | string | undefined; readonly entries?: readonly fs.Dirent[] | undefined }
type Host = Parameters<typeof Reflect.get>[0];
const yes = (): boolean => true, no = (): boolean => false;
const A_FILE = { isFile: yes, isDirectory: no, isSocket: no, isFIFO: no };
const A_FOLDER = { ...A_FILE, isFile: no, isDirectory: yes };
const option = (o: unknown, k: string): unknown => (typeof o === 'object' && o !== null ? Reflect.get(o, k) : undefined);
/** The file's bytes from what readFileSync returned, or undefined when they cannot be told from it (another encoding). */
const bytesOf = (result: unknown, options: unknown): Buffer | string | undefined => {
  if (Buffer.isBuffer(result)) return result;
  const encoding = typeof options === 'string' ? options : option(options, 'encoding');
  return typeof result === 'string' && (encoding === 'utf8' || encoding === 'utf-8') && !result.includes('\ufffd') ? result : undefined;
};

if (files !== null && dir !== undefined) {
  const io = new Map<string, string>();
  const tmp: string[] = [];
  const envNames = new Set<string>();
  const taints = new Set<string>();
  const peers = new Set<string>();
  let envAll = false;
  let quiet = 0;
  // The fs functions before any patch: digests and the log use these, so the recorder never observes itself.
  const raw = { statSync: fs.statSync, readFileSync: fs.readFileSync, readdirSync: fs.readdirSync, writeSync: fs.writeSync, realpathSync: fs.realpathSync };
  const fd = fs.openSync(join(dir, `${String(process.pid)}.jsonl`), 'a');
  const emit = (fact: Readonly<Record<string, unknown>>): void => { raw.writeSync(fd, `${JSON.stringify(fact)}\n`); };
  emit({ h: { pid: process.pid, ppid: process.ppid, files } });
  const dio: DigestIo = realIo;
  // One digest per path and stat identity in this process: a module loaded then read, or a fixture read in a loop, hashes once.
  const memo = new Map<string, { readonly id: string; readonly digest: string }>();
  const memoDigest = (kind: 'f' | 'l', a: string, seen: Seen): string => {
    const { bytes, entries } = seen;
    if (bytes !== undefined && bytes.length <= HASHED_AS_READ && !a.startsWith('/dev/')) {
      return digestOf({ ...dio, statSync: () => A_FILE, readFileSync: () => bytes }, 'f', a);
    }
    if (entries !== undefined) return digestOf({ ...dio, statSync: () => A_FOLDER, readdirSync: () => entries }, 'l', a);
    let id = 'absent';
    try {
      const st = raw.statSync(a, { throwIfNoEntry: false });
      if (st !== undefined) id = `${String(st.mtimeMs)}:${String(st.ctimeMs)}:${String(st.size)}:${String(st.ino)}`;
    } catch { id = 'error'; }
    const k = `${kind}\0${a}`, m = memo.get(k);
    if (m !== undefined && m.id === id && id !== 'error') return m.digest;
    const digest = digestOf(dio, kind, a);
    memo.set(k, { id, digest });
    return digest;
  };
  const taint = (why: string): void => { if (taints.size < 20 && !taints.has(why)) { taints.add(why); emit({ t: why }); } };
  const peer = (c: string): void => { if (!peers.has(c)) { peers.add(c); emit({ c }); } };
  const allEnv = (): void => { if (!envAll) { envAll = true; emit({ ea: 1 }); } };
  const addTmp = (p: string): void => { tmp.push(p); emit({ tmp: p }); };
  const inScratch = (p: string): boolean => tmp.some((t) => p === t || p.startsWith(t + sep));
  /** A key seen twice with two digests changed during the run: the log says CHANGED and the run keeps no receipt. */
  const put = (key: string, digest: string): void => {
    const was = io.get(key), now = was === undefined || was === digest ? digest : 'CHANGED';
    if (now !== was) { io.set(key, now); emit({ io: [key, now] }); }
  };
  const toPath = (p: unknown): string | null => {
    if (typeof p === 'string') return abs(p);
    if (Buffer.isBuffer(p)) return abs(p.toString());
    if (p instanceof URL) return p.protocol === 'file:' ? fileURLToPath(p) : null;
    return null; // a file descriptor: its open was observed
  };
  const note = (kind: 'f' | 'l' | 'w', p: unknown, seen: Seen = {}): void => {
    if (quiet > 0) return;
    const a = toPath(p);
    if (a === null || a === dir || a.startsWith(dir + sep)) return;
    if (kind === 'w') { put(`w\0${a}`, ''); return; }
    if (inScratch(a)) return;
    quiet++; // a digest reads through fs: never observe it
    try { put(`${kind}\0${a}`, memoDigest(kind, a, seen)); } finally { quiet--; }
  };

  // ---- modules ----------------------------------------------------------------------------------------------------
  registerHooks({
    load(url, context, nextLoad) {
      quiet++;
      try { return nextLoad(url, context); } finally { quiet--; if (url.startsWith('file:')) note('f', fileURLToPath(url)); }
    },
  });

  // ---- fs -----------------------------------------------------------------------------------------------------------
  /** `on` hears of a call that threw too: that a file is not there is something the test learned. `whole` hides the call's own opens. */
  const wrap = (obj: Host, name: string, on: (args: unknown[], result: unknown) => void, whole = false): void => {
    const orig: unknown = Reflect.get(obj, name);
    if (typeof orig !== 'function') return;
    const w = function (this: unknown, ...args: unknown[]): unknown {
      let result: unknown;
      if (whole) quiet++;
      try { result = Reflect.apply(orig, this, args); } finally {
        if (whole) quiet--;
        try { on(args, result); } catch (e) { taint(`observer error in ${name}: ${String(e)}`); }
      }
      return result;
    };
    for (const k of Reflect.ownKeys(orig)) if (k !== 'length' && k !== 'name' && k !== 'prototype') {
      const d = Reflect.getOwnPropertyDescriptor(orig, k);
      if (d !== undefined) Reflect.defineProperty(w, k, d);
    }
    Reflect.set(obj, name, w);
  };
  const before = (kind: 'f' | 'l' | 'w', ...at: number[]) => (args: unknown[]): void => { for (const i of at) note(kind, args[i]); };
  const onRead = (args: unknown[], result: unknown): void => { note('f', args[0], { bytes: bytesOf(result, args[1]) }); };
  const onList = (args: unknown[], result: unknown): void => {
    if (option(args[1], 'recursive') === true) { below(args[0]); return; }
    const entries = Array.isArray(result) && result.every((d) => d instanceof fs.Dirent) ? result.filter((d) => d instanceof fs.Dirent) : undefined;
    note('l', args[0], { entries });
  };
  /** A recursive listing learns every folder below it. A link back to a folder on the way ends there. */
  const below = (p: unknown): void => {
    const isFolder = (a: string): boolean => raw.statSync(a, { throwIfNoEntry: false })?.isDirectory() === true;
    const walk = (a: string, on: ReadonlySet<string>): void => {
      note('l', a);
      if (!isFolder(a)) return;
      const real = raw.realpathSync(a);
      if (on.has(real)) return;
      for (const d of raw.readdirSync(a, { withFileTypes: true })) {
        const at = join(a, d.name);
        if (d.isDirectory() || (d.isSymbolicLink() && isFolder(at))) walk(at, new Set([...on, real]));
      }
    };
    const a = toPath(p);
    if (a !== null) walk(a, new Set());
  };
  const writesFlag = (flags: unknown): boolean => (typeof flags === 'number'
    ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0
    : typeof flags === 'string' && /[wa+]/.test(flags));
  const onOpen = (args: unknown[]): void => { note(writesFlag(args[1]) ? 'w' : 'f', args[0]); };
  const onStream = (kind: 'f' | 'w') => (args: unknown[]): void => { note(kind === 'w' || writesFlag(option(args[1], 'flags')) ? 'w' : 'f', args[0]); };
  const onMkdtemp = (result: unknown): void => {
    if (typeof result !== 'string') return;
    addTmp(abs(result));
    quiet++;
    try {
      const real = raw.realpathSync(result);
      if (real !== abs(result)) addTmp(real);
    } catch (e) { taint(`mkdtemp root vanished before it was resolved: ${String(e)}`); } finally { quiet--; }
  };
  const onGlob = (args: unknown[], result: unknown): void => {
    const o = args[1];
    if (option(o, 'exclude') !== undefined || option(o, 'withFileTypes') === true) { taint('a glob with an exclude function or file types'); return; }
    const cwdOpt = option(o, 'cwd');
    const cwd = abs(typeof cwdOpt === 'string' ? cwdOpt : process.cwd());
    if (!Array.isArray(result)) { taint('an async glob'); return; }
    if (quiet === 0 && !inScratch(cwd)) put(`g\0${cwd}\0${JSON.stringify(args[0])}`, `glob:${sha256(result.map(String).toSorted().join('\n'))}`);
  };
  const reads = ['readFile', 'stat', 'statSync', 'lstat', 'lstatSync', 'exists', 'existsSync', 'access', 'accessSync',
    'realpath', 'realpathSync', 'readlink', 'readlinkSync', 'statfs', 'statfsSync', 'watch', 'watchFile'];
  const lists = ['readdir', 'readdirSync', 'opendir', 'opendirSync'];
  const writes1 = ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'mkdir', 'mkdirSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync',
    'unlink', 'unlinkSync', 'truncate', 'truncateSync', 'chmod', 'chmodSync', 'chown', 'chownSync', 'utimes', 'utimesSync', 'lchmod',
    'lchown', 'lchownSync', 'lutimes', 'lutimesSync'];
  const writes2 = ['rename', 'renameSync', 'link', 'linkSync'];
  const copies = ['copyFile', 'copyFileSync', 'cp', 'cpSync'];
  const patchFs = (o: Host, promises: boolean): void => {
    for (const n of reads) wrap(o, n, before('f', 0));
    for (const n of lists) wrap(o, n, onList);
    for (const n of writes1) wrap(o, n, before('w', 0));
    for (const n of ['symlink', 'symlinkSync']) wrap(o, n, before('w', 1)); // symlink(target, path): the path is the write
    for (const n of writes2) wrap(o, n, before('w', 0, 1));
    for (const n of copies) { wrap(o, n, before('f', 0)); wrap(o, n, before('w', 1)); }
    wrap(o, 'open', onOpen);
    wrap(o, 'glob', () => { taint('an async glob'); });
    if (promises) {
      wrap(o, 'mkdtemp', (_a, r) => {
        if (r instanceof Promise) r.then(onMkdtemp).catch((e: unknown) => { taint(`fs.promises.mkdtemp failed: ${String(e)}`); });
      });
      return;
    }
    wrap(o, 'readFileSync', onRead, true);
    wrap(o, 'openSync', onOpen);
    wrap(o, 'createReadStream', onStream('f'));
    wrap(o, 'createWriteStream', onStream('w'));
    wrap(o, 'mkdtempSync', (_a, r) => { onMkdtemp(r); });
    wrap(o, 'globSync', onGlob);
  };
  // fs.mkdtemp's callback must be swapped before the call.
  const mkdtempCb: unknown = Reflect.get(fs, 'mkdtemp');
  patchFs(fs, false);
  if (typeof mkdtempCb === 'function') {
    Reflect.set(fs, 'mkdtemp', function (this: unknown, ...args: unknown[]): unknown {
      const i = args.findIndex((a) => typeof a === 'function');
      const cb = args[i];
      if (typeof cb === 'function') {
        args[i] = (e: unknown, p: unknown): unknown => { if (e === null || e === undefined) onMkdtemp(p); return Reflect.apply(cb, undefined, [e, p]); };
      }
      return Reflect.apply(mkdtempCb, this, args);
    });
  }
  patchFs(fs.promises, true);
  for (const o of [fs.realpath, fs.realpathSync]) wrap(o, 'native', before('f', 0));

  // ---- process.env --------------------------------------------------------------------------------------------------
  const realEnv = process.env;
  const heard = (k: string | symbol): void => { if (typeof k === 'string' && quiet === 0 && !envNames.has(k)) { envNames.add(k); emit({ e: k }); } };
  const filesEnv = files.join('\n');
  realEnv[OBS_FILES_ENV] = filesEnv; // descendants inherit the attribution
  process.env = new Proxy(realEnv, {
    get(t, k) { heard(k); return Reflect.get(t, k); },
    has(t, k) { heard(k); return Reflect.has(t, k); },
    getOwnPropertyDescriptor(t, k) { heard(k); return Reflect.getOwnPropertyDescriptor(t, k); },
    ownKeys(t) { if (quiet === 0) allEnv(); return Reflect.ownKeys(t); },
  });

  // ---- child processes ----------------------------------------------------------------------------------------------
  const hookImport = (realEnv['NODE_OPTIONS'] ?? '').split(/\s+/).find((t) => t.includes(HOOK_NAME)) ?? '';
  const isNode = (cmd: unknown): boolean => typeof cmd === 'string' && (cmd === process.execPath || /(?:^|[/\\])node(?:\.exe)?$/.test(cmd));
  const tracked = (env: unknown): boolean => {
    const e = typeof env === 'object' && env !== null ? env : realEnv;
    const opts = Reflect.get(e, 'NODE_OPTIONS');
    return Reflect.get(e, OBS_DIR_ENV) === dir && Reflect.get(e, OBS_FILES_ENV) === filesEnv && typeof opts === 'string' && opts.includes(HOOK_NAME);
  };
  const child = (kind: 'file' | 'shell' | 'fork') => (args: unknown[]): void => {
    if (kind === 'shell') { taint(`a shell command (${String(args[0]).split(' ')[0] ?? ''})`); return; }
    const at = args.findIndex((a, i) => i >= 1 && a !== null && typeof a === 'object' && !Array.isArray(a));
    const o = at < 0 ? undefined : args[at];
    const shell = option(o, 'shell');
    if (shell !== undefined && shell !== false) { taint(`a shell command (${String(args[0])})`); return; }
    if (kind !== 'fork' && !isNode(args[0])) { taint(`spawns ${String(args[0]).split(/[/\\]/).at(-1) ?? ''}`); return; }
    const env = option(o, 'env');
    if (tracked(env)) { emit({ n: 1 }); return; }
    const own = option(env, OBS_DIR_ENV);
    if (own !== undefined && own !== dir) { taint('a node child observed by another run (a nested cache)'); return; }
    if (typeof o === 'object' && o !== null && typeof env === 'object' && env !== null && hookImport !== '') {
      // A node child given its own env: keep watching it. The env only gains the observer's own variables.
      const opts = option(env, 'NODE_OPTIONS');
      const nodeOptions = `${typeof opts === 'string' ? opts : ''} ${hookImport}`.trim();
      args[at] = { ...o, env: { ...env, [OBS_DIR_ENV]: dir, [OBS_FILES_ENV]: filesEnv, NODE_OPTIONS: nodeOptions } };
      emit({ n: 1 });
      return;
    }
    taint('a node child process without the observer');
  };
  const guard = (n: string, kind: 'file' | 'shell' | 'fork'): void => {
    const orig: unknown = Reflect.get(cp, n);
    if (typeof orig !== 'function') return;
    const check = child(kind);
    const w = function (this: unknown, ...args: unknown[]): unknown {
      check(args);
      quiet++; // child_process enumerates process.env itself when no env is given: not the test reading it
      try { return Reflect.apply(orig, this, args); } finally { quiet--; }
    };
    for (const k of Reflect.ownKeys(orig)) if (k !== 'length' && k !== 'name' && k !== 'prototype') {
      const d = Reflect.getOwnPropertyDescriptor(orig, k);
      if (d !== undefined) Reflect.defineProperty(w, k, d);
    }
    Reflect.set(cp, n, w);
  };
  for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) guard(n, 'file');
  for (const n of ['exec', 'execSync']) guard(n, 'shell');
  guard('fork', 'fork');

  // ---- network, threads ---------------------------------------------------------------------------------------------
  const connect: unknown = Reflect.get(net.Socket.prototype, 'connect');
  if (typeof connect === 'function') {
    Reflect.set(net.Socket.prototype, 'connect', function (this: net.Socket, ...args: unknown[]): unknown {
      const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
      const o = typeof first === 'object' && first !== null ? first : null;
      const path = o !== null ? option(o, 'path') : typeof first === 'string' && !/^\d+$/.test(first) ? first : undefined;
      if (typeof path === 'string') peer(`unix:${abs(path)}`);
      else {
        const host = o !== null ? option(o, 'host') : args[1];
        peer(`tcp:${typeof host === 'string' ? host : 'localhost'}:${String(o !== null ? option(o, 'port') : first)}`);
      }
      return Reflect.apply(connect, this, args);
    });
  }
  const listen: unknown = Reflect.get(net.Server.prototype, 'listen');
  if (typeof listen === 'function') {
    Reflect.set(net.Server.prototype, 'listen', function (this: net.Server, ...args: unknown[]): unknown {
      this.once('listening', () => {
        const a = this.address();
        emit({ l: typeof a === 'string' ? `unix:${abs(a)}` : a === null ? 'unknown' : `tcp:${String(a.port)}` });
      });
      return Reflect.apply(listen, this, args);
    });
  }
  for (const n of ['lookup', 'resolve', 'resolve4', 'resolve6', 'lookupService']) {
    for (const o of [dns, dns.promises]) wrap(o, n, (args) => { emit({ d: String(args[0]) }); });
  }
  const here = new Set<unknown>(['127.0.0.1', '::1', 'localhost']);
  const udp = dgram.Socket.prototype;
  const bind: unknown = Reflect.get(udp, 'bind');
  if (typeof bind === 'function') {
    Reflect.set(udp, 'bind', function (this: dgram.Socket, ...args: unknown[]): unknown {
      this.once('listening', () => {
        const a = this.address();
        if (here.has(a.address)) emit({ l: `udp:${String(a.port)}` }); else taint('a UDP socket other machines can reach');
      });
      return Reflect.apply(bind, this, args);
    });
  }
  for (const n of ['send', 'connect']) {
    const real: unknown = Reflect.get(udp, n);
    if (typeof real !== 'function') continue;
    Reflect.set(udp, n, function (this: dgram.Socket, ...args: unknown[]): unknown {
      const rest = n === 'send' ? args.slice(1) : args;
      const host = rest.find((x) => typeof x === 'string') ?? '127.0.0.1';
      const port = rest.findLast((x) => typeof x === 'number');
      if (!here.has(host)) taint('a UDP socket that sends to another machine');
      else if (typeof port === 'number') peer(`udp:${String(host)}:${String(port)}`);
      return Reflect.apply(real, this, args);
    });
  }
  for (const n of ['addMembership', 'addSourceSpecificMembership']) wrap(udp, n, () => { taint('a UDP socket other machines can reach'); });
  Reflect.set(wt, 'Worker', new Proxy(wt.Worker, { construct(t, a, nt) { taint('a worker thread'); return Reflect.construct(t, a, nt); } }));

  syncBuiltinESMExports();
  process.on('exit', () => { quiet++; emit({ ms: Math.round(performance.now()) }); });
}
