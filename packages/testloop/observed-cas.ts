// Strict observed-input test cache: a test file's pass is keyed on what its process tree was SEEN to read (observe-hook.ts),
// and every byte of that is verified again before the pass is reused, so no stale hit survives a changed input the test
// looked at. Pure JS: Linux and macOS get the same strict cache with no kernel tracer.
//
//   observerEnv   the environment a cached run starts its test processes with (NODE_OPTIONS=--import=observe-hook.ts)
//   readObsLogs   the observation dir's logs; a torn last line (a killed process) is dropped, any other bad line voids the log
//   aggregate     one test file's logs -> its manifest, or the reason it gets none. Fail closed, every way: no receipt when
//                 the tree wrote outside the mkdtemp dirs it made itself, started a program the hook cannot follow, lost a
//                 node child's log, talked to anything but its own servers, did DNS for any host but localhost, or saw an
//                 input change during the run
//   manifestHolds every input digests the same now. Fail fast: environment first, then inputs already digested in this
//                 lookup (no disk), then the test file itself, then the rest
//   recordReceipt / lookupReceipt  digest-named receipts under <dir>/v1/<prekey>/; a tampered, foreign or stale one is a miss.
//                 lookup reads a list of dirs (local first, then a read-only trunk store) and never writes
// Only a pass is recorded; a miss is never a skip: every test without a valid receipt runs.
import { globSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { OBS_DIR_ENV, OBS_FILES_ENV, digestOf, realIo, sha256 } from './observed-digest.ts';

const CAS_VERSION = 1;
/** Receipts kept per prekey: the newest few manifests (a branch switch back and forth reuses either). */
const KEEP = 8;
/** The recorder itself, for NODE_OPTIONS and for the harness digest. */
export const OBSERVE_HOOK = join(import.meta.dirname, 'observe-hook.ts');
/** Set by the runner per run, never a test input. */
const RUNNER_ENV: ReadonlySet<string> = new Set([OBS_DIR_ENV, OBS_FILES_ENV]);
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

export interface ObsLog {
  readonly pid: number;
  readonly ppid: number;
  readonly files: readonly string[];
  /** `f|l|w\0<abs>` or `g\0<cwd>\0<pattern json>` -> digest (`CHANGED` when two reads disagreed). */
  readonly io: ReadonlyMap<string, string>;
  readonly env: readonly string[];
  readonly envAll: boolean;
  readonly taints: readonly string[];
  /** Node children it started with the hook kept: each must leave a log of its own. */
  readonly kids: number;
  readonly tmp: readonly string[];
  readonly connects: readonly string[];
  readonly listens: readonly string[];
  readonly dns: readonly string[];
}

export interface Manifest {
  readonly file: string;
  readonly inputs: readonly (readonly [string, string])[];
  readonly env: readonly (readonly [string, string | null])[];
  /** sha256 of the whole environment (less RUNNER_ENV) when the tree enumerated it; null otherwise. */
  readonly envAll: string | null;
}

export type Observed = { readonly ok: true; readonly manifest: Manifest } | { readonly ok: false; readonly reason: string };

export interface HoldsOptions {
  readonly root: string;
  readonly env: ReadonlyMap<string, string>;
  /** Memoized digests over one lookup pass: shared across files, so each input is hashed at most once. */
  readonly cur: Map<string, string>;
  /** Digest of one input key now; defaults to the filesystem. Injected by tests to count disk work. */
  readonly digest?: (key: string) => string | null;
}

/** The environment that turns the recorder on in a test process and every node descendant it starts. */
export function observerEnv(o: { readonly obsDir: string; readonly files?: readonly string[]; readonly base?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  const base = o.base ?? process.env;
  const opts = `${base['NODE_OPTIONS'] ?? ''} --import=${pathToFileURL(OBSERVE_HOOK).href}`.trim();
  return { ...base, [OBS_DIR_ENV]: o.obsDir, NODE_OPTIONS: opts, ...(o.files === undefined ? {} : { [OBS_FILES_ENV]: o.files.join('\n') }) };
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** One process's log, or null when a line other than a torn last one is not a fact. */
export function parseObsLog(body: string): ObsLog | null {
  const lines = body.split('\n');
  if (lines.at(-1) !== '') lines.pop(); // torn last line: a fact no code saw yet
  const io = new Map<string, string>(), env: string[] = [], taints: string[] = [], tmp: string[] = [];
  const connects: string[] = [], listens: string[] = [], dns: string[] = [];
  let head: { pid: number; ppid: number; files: string[] } | null = null, envAll = false, kids = 0;
  for (const line of lines) {
    if (line === '') continue;
    let fact: unknown;
    try { fact = parseJson(line); } catch { return null; }
    if (!isRecord(fact)) return null;
    const h = fact['h'];
    if (isRecord(h)) {
      const { pid, ppid, files } = h;
      if (typeof pid !== 'number' || typeof ppid !== 'number' || !Array.isArray(files)) return null;
      head = { pid, ppid, files: files.filter((f): f is string => typeof f === 'string') };
    }
    const pair = fact['io'];
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') io.set(pair[0], pair[1]);
    for (const [k, into] of [['e', env], ['t', taints], ['tmp', tmp], ['c', connects], ['l', listens], ['d', dns]] as const) {
      const v = text(fact[k]);
      if (v !== null) into.push(v);
    }
    if (fact['ea'] === 1) envAll = true;
    if (fact['n'] === 1) kids++;
  }
  return head === null ? null : { ...head, io, env, envAll, taints, kids, tmp, connects, listens, dns };
}

/** Every `<pid>.jsonl` log in the observation dir, and the names of those that are not logs. */
export function readObsLogs(dir: string): { readonly logs: readonly ObsLog[]; readonly unreadable: readonly string[] } {
  const logs: ObsLog[] = [], unreadable: string[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.jsonl')).toSorted()) {
    const log = parseObsLog(readFileSync(join(dir, name), 'utf8'));
    if (log === null) unreadable.push(name); else logs.push(log);
  }
  return { logs, unreadable };
}

const under = (p: string, roots: readonly string[]): boolean => roots.some((r) => p === r || p.startsWith(r + sep));
/** A repo path as `@/<posix rel>`, anything else as itself: receipts move between checkouts of one repo. */
const keyOf = (root: string, abs: string): string => {
  const rel = relative(root, abs);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? abs : `@/${rel.split(sep).join('/')}`;
};
const pathOf = (root: string, key: string): string => (key.startsWith('@/') ? join(root, ...key.slice(2).split('/')) : key);

/** sha256 over every name=value line, less RUNNER_ENV. */
export function envDigest(env: ReadonlyMap<string, string>): string {
  return sha256([...env].filter(([n]) => !RUNNER_ENV.has(n)).map(([n, v]) => `${n}=${v}`).toSorted().join('\n'));
}

/** One test file's manifest from the logs of its process tree, or why it has none. `file` is repo-relative. */
export function aggregate(logs: readonly ObsLog[], o: { readonly root: string; readonly file: string; readonly env: ReadonlyMap<string, string> }): Observed {
  const no = (reason: string): Observed => ({ ok: false, reason });
  const target = resolve(o.root, o.file);
  const mine = logs.filter((l) => l.files.includes(target));
  if (mine.length === 0) return no('left no observation log');
  for (const l of mine) {
    if (l.taints[0] !== undefined) return no(l.taints[0]);
    if (mine.filter((c) => c.ppid === l.pid).length < l.kids) return no('a node child left no log (killed before it started, or detached)');
  }
  const scratch = mine.flatMap((l) => l.tmp);
  const listens = new Set(mine.flatMap((l) => l.listens));
  for (const c of mine.flatMap((l) => l.connects)) {
    const unix = /^unix:(.+)$/.exec(c)?.[1];
    if (unix !== undefined) { if (!under(unix, scratch) && !listens.has(c)) return no(`talks to ${c}: not its own socket`); continue; }
    const net = /^(tcp|udp):(.+):(\d+|undefined)$/.exec(c);
    if (net === null || !LOOPBACK.has(net[2] ?? '') || !listens.has(`${net[1] ?? ''}:${net[3] ?? ''}`)) return no(`talks to ${c}: not its own server`);
  }
  const host = mine.flatMap((l) => l.dns).find((d) => d !== 'localhost');
  if (host !== undefined) return no(`looks up ${host}: only localhost is the test's own`);
  const inputs = new Map<string, string>();
  for (const [key, digest] of mine.flatMap((l) => [...l.io])) {
    const kind = key.slice(0, 1), [path = '', pattern] = key.slice(2).split('\0');
    if (kind === 'w') { if (!under(path, scratch)) return no(`writes ${keyOf(o.root, path)} outside its own scratch`); continue; }
    if (under(path, scratch)) continue;
    const k = kind === 'g' ? `g ${keyOf(o.root, path)}\0${pattern ?? ''}` : `${kind} ${keyOf(o.root, path)}`;
    const was = inputs.get(k);
    if (digest === 'CHANGED' || (was !== undefined && was !== digest)) return no(`${k.slice(2)} changed during the run`);
    inputs.set(k, digest);
  }
  const names = [...new Set(mine.flatMap((l) => l.env))].filter((n) => !RUNNER_ENV.has(n)).toSorted();
  return {
    ok: true,
    manifest: {
      file: o.file,
      inputs: [...inputs].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      env: names.map((n) => [n, o.env.get(n) ?? null] as const),
      envAll: mine.some((l) => l.envAll) ? envDigest(o.env) : null,
    },
  };
}

/** What one input key digests to now, or null when it names no path. */
function digestNow(root: string, key: string): string | null {
  const kind = key.slice(0, 1), [p = '', pattern = ''] = key.slice(2).split('\0');
  if (p === '') return null;
  const abs = pathOf(root, p);
  if (kind === 'f' || kind === 'l') return digestOf(realIo, kind, abs);
  if (kind !== 'g') return null;
  let pat: unknown;
  try { pat = parseJson(pattern); } catch { return 'error'; }
  if (typeof pat !== 'string' && !(Array.isArray(pat) && pat.every((x) => typeof x === 'string'))) return 'error';
  try { return `glob:${sha256(globSync(pat, { cwd: abs }).map(String).toSorted().join('\n'))}`; } catch { return 'error'; }
}

/** Whether every input of `m` digests the same now. Cheap checks first; the first mismatch returns with no further disk work. */
export function manifestHolds(m: Manifest, o: HoldsOptions): boolean {
  for (const [n, v] of m.env) if ((o.env.get(n) ?? null) !== v) return false;
  if (m.envAll !== null && m.envAll !== envDigest(o.env)) return false;
  // Pass 1, memory only: an input this lookup already digested, and differs, ends it before any disk I/O.
  for (const [key, want] of m.inputs) {
    const got = o.cur.get(key);
    if (got !== undefined && got !== want) return false;
  }
  const digest = o.digest ?? ((key: string) => digestNow(o.root, key));
  const now = (key: string): string | null => {
    const had = o.cur.get(key);
    if (had !== undefined) return had;
    const got = digest(key);
    if (got !== null) o.cur.set(key, got);
    return got;
  };
  // The test file itself is the input most likely to have changed: check it before hashing the rest.
  const self = m.inputs.find(([key]) => key === `f @/${m.file}`);
  if (self !== undefined && now(self[0]) !== self[1]) return false;
  for (const [key, want] of m.inputs) if (now(key) !== want) return false;
  return true;
}

/** Everything a pass depends on beyond its manifest: cache version, runtime, platform, harness bytes, runner flags and the file. */
export function prekeyOf(o: {
  readonly file: string; readonly harness: string; readonly flags: readonly string[];
  readonly node?: string; readonly platform?: string; readonly arch?: string;
}): string {
  const runtime = [o.node ?? process.version, o.platform ?? process.platform, o.arch ?? process.arch];
  return sha256([`observed-cas/v${String(CAS_VERSION)}`, ...runtime, o.harness, ...o.flags, `test ${o.file}`].join('\0'));
}

const isPair = (p: unknown): p is [string, unknown] => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string';
const inputPairs = (v: unknown): v is [string, string][] => Array.isArray(v) && v.every((p) => isPair(p) && typeof p[1] === 'string');
const envPairs = (v: unknown): v is [string, string | null][] => Array.isArray(v) && v.every((p) => isPair(p) && (typeof p[1] === 'string' || p[1] === null));

/** A manifest read back from a receipt, or null when it is not one. */
export function parseManifest(v: unknown): Manifest | null {
  if (!isRecord(v) || typeof v['file'] !== 'string') return null;
  const { inputs, env, envAll } = v;
  if (!inputPairs(inputs) || !envPairs(env) || (envAll !== null && typeof envAll !== 'string')) return null;
  return { file: v['file'], inputs, env, envAll };
}

const receiptDir = (dir: string, prekey: string): string => join(dir, `v${String(CAS_VERSION)}`, prekey);
const RECEIPT = /^[0-9a-f]{64}\.json$/;
const newestFirst = (d: string): string[] => {
  let names: string[];
  try { names = readdirSync(d).filter((n) => RECEIPT.test(n)); } catch { return []; }
  const at = (n: string): number => statSync(join(d, n), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return names.map((n) => ({ n, t: at(n) })).toSorted((a, b) => b.t - a.t || (a.n < b.n ? -1 : 1)).map((x) => x.n);
};

/** Atomically publishes a pass and prunes past the newest KEEP; returns the receipt's digest. */
export function recordReceipt(dir: string, prekey: string, m: Manifest): string {
  const body = JSON.stringify(m), digest = sha256(body), d = receiptDir(dir, prekey);
  mkdirSync(d, { recursive: true });
  const tmp = join(d, `.${digest}.${String(process.pid)}.tmp`);
  writeFileSync(tmp, body);
  renameSync(tmp, join(d, `${digest}.json`));
  for (const old of newestFirst(d).slice(KEEP)) rmSync(join(d, old), { force: true });
  return digest;
}

/** The receipt digest `file` may reuse now, or null (absent, corrupt, tampered, foreign, or any input differs: the test runs). */
export function lookupReceipt(dirs: readonly string[], prekey: string, file: string, o: HoldsOptions): string | null {
  for (const dir of dirs) {
    const d = receiptDir(dir, prekey);
    for (const name of newestFirst(d).slice(0, KEEP * 2)) {
      let body: string, m: Manifest | null;
      try { body = readFileSync(join(d, name), 'utf8'); m = parseManifest(parseJson(body)); } catch { continue; } // corrupt: a miss
      if (m === null || m.file !== file) continue;
      // Digest last, over the bytes read: a stale manifest is the common miss and costs no hash of the receipt.
      if (manifestHolds(m, o) && sha256(body) === name.slice(0, -'.json'.length)) return name.slice(0, -'.json'.length);
    }
  }
  return null;
}
