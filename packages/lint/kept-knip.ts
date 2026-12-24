// knip, with what it read of each file kept for every checkout on this machine. knip's own --cache asks only whether the file is the same,
// and what it keeps also says where each import leads: a file that goes or comes elsewhere leaves it wrong. In knip 6 all that a file's
// reading takes from the rest of the tree comes through one function, resolveModule. So what is kept here is used only when the bytes,
// knip's options for the file and the plugins that read along are the same, and resolveModule, asked again, gives every answer it gave then.
// All else (configs, workflows, scripts, who uses what) knip works out anew each time.
import { hash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { deserialize, serialize } from 'node:v8';

/** The knip whose insides these are. Another version runs as it is, without anything kept. */
export const KNOWN = '6.55.0';
/** A store of more parts than this, or of more than three times what a run needs, becomes one part of at most twice that, or LEAST bytes.
 *  There are at most STORES: one for each knip, node, machine kind and set of plugins. */
const PARTS = 24, STORES = 4, LEAST = 16 << 20;

type Obj = Record<string, unknown>;
interface Meant { readonly resolvedFileName: string; readonly isExternalLibraryImport: boolean; readonly packageName?: string | undefined }
type Resolve = (specifier: string, from: string) => Meant | undefined;
interface Principal {
  resolveModule: Resolve; readonly isReportExports: boolean; readonly skipExportsAnalysis: ReadonlySet<string>;
  readonly fileManager: { getCompiler(f: string, ext: string): unknown; loadSourceText(f: string): unknown };
  init: (this: Principal) => void; reconcileCache: (this: Principal) => void; getCachedFile: (this: Principal, f: string) => Obj | undefined;
  analyzeSourceFile: (this: Principal, f: string, text: string, options: Obj, ownUse: unknown, parsed?: unknown, kept?: unknown) => Obj;
}
interface Worker { registerVisitors: (this: Worker, o: { readonly registeredPlugins: ReadonlySet<string> }) => void }
export interface Insides {
  readonly principal: Principal; readonly worker: Worker; readonly parse: (f: string, text: string) => unknown;
  /** The code of knip and of the parser, and all else that is the same for a whole run. */
  readonly about: string;
}
/** `body`: every answer of resolveModule that the reading rests on, and what knip made of the file, with paths of the checkout `root`.
 *  `sum`: over all of it and the name it is kept under, so that a damaged one, or one in another's place, is none. */
interface Reading { readonly root: string; readonly about: string; readonly body: Uint8Array; readonly sum: string }

const same = (a: Meant | undefined, b: Meant | undefined): boolean => a === b || a !== undefined && b !== undefined
  && a.resolvedFileName === b.resolvedFileName && a.isExternalLibraryImport === b.isExternalLibraryImport && a.packageName === b.packageName;

/** Every path of checkout `a` in a value that nobody else holds becomes one of checkout `b`, in place: a copy costs four times as much. */
function moved(v: unknown, a: string, b: string): unknown {
  const from = `${a}/`, go = (x: unknown): unknown => {
    if (typeof x === 'string') return x.startsWith(from) ? b + x.slice(a.length) : x;
    if (typeof x !== 'object' || x === null) return x;
    if (x instanceof Set || x instanceof Map) {
      const all: readonly unknown[] = [...x];
      x.clear();
      for (const y of all) if (x instanceof Set) x.add(go(y)); else { const [k, z] = y as [unknown, unknown]; x.set(go(k), go(z)); }
      return x;
    }
    const o = x as Obj;
    for (const k of Object.keys(o)) { const y = o[k], z = typeof y === 'number' || typeof y === 'boolean' ? y : go(y); if (z !== y) o[k] = z; }
    return o;
  };
  return a === b ? v : go(v);
}

/** As the bytes knip gets: JSON would lose a Set. */
const written = (v: unknown): string => serialize(v).toString('latin1');
const sumOf = (name: string, r: Omit<Reading, 'sum'>): string => hash('sha1', Buffer.concat([Buffer.from(`${name}\0${r.root}\0${r.about}\0`), r.body]));

function readPart(path: string): ReadonlyMap<string, Reading> {
  let all: unknown;
  try { all = deserialize(readFileSync(path)); } catch { return new Map(); } // another run made room, or the part is damaged
  return all instanceof Map ? all as Map<string, Reading> : new Map<string, Reading>();
}
/** Whole or not at all: beside its place first. */
function writePart(dir: string, name: string, all: ReadonlyMap<string, Reading>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `.${name}`), serialize(all));
  renameSync(join(dir, `.${name}`), join(dir, name));
}
const parts = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith('.')).toSorted() : [];

const size = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
const weigh = (all: ReadonlyMap<string, Reading>): number => { let n = 0; for (const r of all.values()) n += r.body.byteLength; return n; };

/** Makes room. `store`: every reading there is, the longest unused first; `need`: how many bytes this run used of it. */
function tidy(home: string, dir: string, store: ReadonlyMap<string, Reading>, need: number, name: string): void {
  const had = parts(dir), room = Math.max(LEAST, 2 * need);
  if (had.length > PARTS || had.reduce((n, f) => n + size(join(dir, f)), 0) > 1.5 * room) {
    const stay: [string, Reading][] = [];
    let n = 0;
    for (const e of [...store].toReversed()) { n += e[1].body.byteLength; if (n > room) break; stay.push(e); }
    writePart(dir, `${name}-all`, new Map(stay.toReversed()));
    for (const f of had) rmSync(join(dir, f), { force: true });
  }
  const age = (d: string): number => statSync(join(home, d), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  for (const d of readdirSync(home).toSorted((x, y) => age(y) - age(x)).slice(STORES)) rmSync(join(home, d), { recursive: true, force: true });
}

/** From here on this process's knip takes its readings from the store in `home`, and leaves the new ones there. */
export function keepReadings(k: Insides, root: string, home: string): void {
  const { principal: p, worker: w } = k, plugins = new Set<string>();
  const { init, analyzeSourceFile, reconcileCache } = p, { registerVisitors } = w;
  const store = new Map<string, Reading>(), used = new Map<string, Reading>(), fresh = new Map<string, Reading>(), inside = `${root}/`;
  let dir = '';
  /** A file and its bytes; none for one outside the checkout, or one that a plugin turns into source first. */
  const nameOf = (self: Principal, f: string): string | undefined => {
    if (!f.startsWith(inside) || self.fileManager.getCompiler(f, extname(f))) return undefined;
    const bare = self.skipExportsAnalysis.has(f) || !self.isReportExports;
    try { return `${f.slice(inside.length)}\0${hash('sha1', readFileSync(f))}\0${String(bare)}`; } catch { return undefined; }
  };
  w.registerVisitors = function (o) {
    registerVisitors.call(this, o);
    for (const n of o.registeredPlugins) plugins.add(n);
  };
  p.init = function () {
    init.call(this);
    dir = join(home, hash('sha256', [k.about, process.version, process.platform, process.arch, ...[...plugins].toSorted()].join('\n')).slice(0, 24));
    for (const f of parts(dir)) for (const [n, r] of readPart(join(dir, f))) { store.delete(n); store.set(n, r); }
  };
  // knip asks this first and gives what it got to analyzeSourceFile, which has the rest of what the reading rests on.
  p.getCachedFile = function (f) { const n = nameOf(this, f); return n !== undefined && store.has(n) ? {} : undefined; };
  p.analyzeSourceFile = function (f, given, options, ownUse, parsed, kept) {
    const name = nameOf(this, f), about = written([options, ownUse]), was = name === undefined ? undefined : store.get(name), real = this.resolveModule;
    if (name !== undefined && was?.about === about && was.sum === sumOf(name, was)) {
      const [asked, read] = moved(deserialize(was.body), was.root, root) as [[string, Meant | undefined][], Obj];
      if (asked.every(([s, m]) => same(m, real(s, f)))) { used.set(name, was); return read; }
    }
    const text = kept === undefined ? given : String(this.fileManager.loadSourceText(f)), tree = kept === undefined ? parsed : k.parse(f, text);
    const asked = new Map<string, Meant | undefined>();
    let alone = !text.includes(root);
    this.resolveModule = (s, from) => { const m = real(s, from); if (from !== f) alone = false; asked.set(s, m); return m; };
    // knip would look in its own cache here once more.
    Object.defineProperty(this, 'getCachedFile', { value: () => undefined, configurable: true });
    try {
      const read = analyzeSourceFile.call(this, f, text, options, ownUse, tree);
      if (name !== undefined && alone && name === nameOf(this, f)) {
        const r = { root, about, body: serialize([[...asked], read]) };
        fresh.set(name, { ...r, sum: sumOf(name, r) });
      }
      return read;
    } finally {
      this.resolveModule = real;
      Reflect.deleteProperty(this, 'getCachedFile');
    }
  };
  p.reconcileCache = function () {
    reconcileCache.call(this);
    if (fresh.size === 0) return;
    const name = `${String(Date.now())}-${String(process.pid)}`;
    try {
      writePart(dir, name, fresh);
      for (const [n, r] of [...used, ...fresh]) { store.delete(n); store.set(n, r); }
      tidy(home, dir, store, weigh(used) + weigh(fresh), name);
    } catch (e) { process.stderr.write(`siso-knip: nothing kept: ${e instanceof Error ? e.message : String(e)}\n`); }
  };
}
