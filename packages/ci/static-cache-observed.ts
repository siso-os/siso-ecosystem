// Observed-input & audited-scan narrowing for cross-PR static-check caching (S2-02).
// Records exact git blobs of read files, listed directory entries, negative lookups, and audited reader digests.
// Fail-closed: any unwitnessed process, unknown/changed reader identity, disallowed child, external read,
// or non-regular git tree entry rejects narrowing and falls back to the whole-tree key only.
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson, sha256, writeFileWhole } from '../contract/contract.api.ts';
import { canonicalJson } from './proof-passport.ts';

/** Paths representing one static-check execution context. */
export interface StaticRunPaths {
  readonly root: string;
  readonly work: string;
  readonly kit: string;
  readonly today: string;
}

/** Minimal filesystem probe needed for observed input identity checks. */
export interface ObservedProbe {
  readonly exists: (path: string) => boolean;
  readonly stamp: (path: string) => string | null;
}

/** Async git runner scoped to a repository checkout. */
export type AsyncGitRunner = (args: readonly string[]) => Promise<string | null>;

/** Ignored paths a fresh checkout may hold mid-run (e.g. incremental compiler buildinfo). */
export const IGNORED_OK: readonly string[] = ['.out/'];

/** Exact string-array equality. */
export const sameArgs = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** Atomic JSON write: readers observe either the previous file or the complete canonical JSON. */
export function writeWholeJson(dir: string, name: string, body: unknown): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileWhole(join(dir, `${name}.json`), `${canonicalJson(body)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Fold run-specific absolute paths to stable placeholders (longest path first to handle nested trees). */
export function foldPaths(ctx: StaticRunPaths, text: string): string {
  const raw: readonly (readonly [string, string])[] = [
    [ctx.root, '<root>'],
    [ctx.work, '<work>'],
    [ctx.kit, '<kit>'],
  ];
  const pairs = raw.filter(([prefix]) => prefix !== '').toSorted((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [prefix, token] of pairs) out = out.split(prefix).join(token);
  return out;
}

function unfoldPaths(ctx: StaticRunPaths, text: string): string {
  return text
    .replace(/^<root>/, () => ctx.root)
    .replace(/^<work>/, () => ctx.work)
    .replace(/^<kit>/, () => ctx.kit);
}

/** Linear-time single-segment wildcard matcher supporting `*` and `?` with zero regex compilation. */
function matchSegment(pat: string, seg: string): boolean {
  let pi = 0, si = 0, star = -1, mark = 0;
  while (si < seg.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === seg[si])) {
      pi++;
      si++;
    } else if (pi < pat.length && pat[pi] === '*') {
      star = pi++;
      mark = si;
    } else if (star >= 0) {
      pi = star + 1;
      si = ++mark;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === '*') pi++;
  return pi === pat.length;
}

function expandBraces(pattern: string, depth = 0): string[] {
  if (depth >= 4) return [pattern];
  const open = pattern.indexOf('{');
  if (open < 0) return [pattern];
  let level = 0, close = -1;
  const parts: string[] = [];
  let start = open + 1;
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '{') level++;
    else if (ch === '}') {
      level--;
      if (level === 0) {
        parts.push(pattern.slice(start, i));
        close = i;
        break;
      }
    } else if (ch === ',' && level === 1) {
      parts.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  if (close < 0 || parts.length === 0) return [pattern];
  const pre = pattern.slice(0, open), post = pattern.slice(close + 1);
  return parts.flatMap((alt) => expandBraces(`${pre}${alt}${post}`, depth + 1));
}

function matchPathParts(patParts: readonly string[], pathParts: readonly string[]): boolean {
  const m = patParts.length, n = pathParts.length;
  let prev = Array.from({ length: n + 1 }, () => false);
  prev[0] = true;
  for (let i = 1; i <= m; i++) {
    const curr = Array.from({ length: n + 1 }, () => false);
    const p = patParts[i - 1] ?? '';
    if (p === '**') {
      curr[0] = prev[0] === true;
      for (let j = 1; j <= n; j++) curr[j] = prev[j] === true || curr[j - 1] === true;
    } else {
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j - 1] === true && matchSegment(p, pathParts[j - 1] ?? '');
      }
    }
    prev = curr;
  }
  return prev[n] === true;
}

/** ReDoS-free linear-time glob matcher supporting `*`, `**`, `?`, and `{a,b}` alternatives. */
export function globMatch(pattern: string, path: string): boolean {
  const norm = path.replace(/^\/+/, '');
  const pathParts = norm === '' ? [] : norm.split('/');
  for (const variant of expandBraces(pattern.replace(/^\/+/, ''))) {
    const patParts = variant === '' ? [] : variant.split('/');
    if (matchPathParts(patParts, pathParts)) return true;
  }
  return false;
}

/** Pinned reader implementation fingerprint: a changed or newly added reader file fails closed until audited. */
export interface ReaderPin {
  /** Globs selecting every source file that implements or configures the static check reader. */
  readonly readerGlobs: readonly string[];
  /** Audited SHA-256 digests of canonical `[path, "mode sha"][]` entries matching `readerGlobs`. */
  readonly auditedDigests: readonly string[];
  /** Optional kit pin. `'kit.lock'` takes the commit from `bedrockRef` in the checkout's own kit.lock, so a kit delivery needs no edit here.
   *  A list allows only those commits, and misses on every kit update until somebody adds the new one. */
  readonly auditedKitHeads?: readonly string[] | 'kit.lock';
}

/** The kit commit that a kit.lock pins, or null when it is missing, malformed or names no full commit. */
export function readBedrockRef(lock: Buffer | null): string | null {
  if (lock === null) return null;
  try {
    const doc = parseJson(lock.toString('utf8'));
    const ref: unknown = typeof doc === 'object' && doc !== null ? Reflect.get(doc, 'bedrockRef') : null;
    return typeof ref === 'string' && /^[0-9a-f]{40}$/.test(ref) ? ref : null;
  } catch {
    return null;
  }
}

/** The kit commits a reader pin allows in `root`. No readable kit.lock allows none: the check then runs fresh. */
export function auditedKitHeads(root: string, pin: ReaderPin): readonly string[] | null {
  if (pin.auditedKitHeads !== 'kit.lock') return pin.auditedKitHeads ?? null;
  const path = join(root, 'kit.lock');
  const ref = statSync(path, { throwIfNoEntry: false })?.isFile() === true ? readBedrockRef(readFileSync(path)) : null;
  return ref === null ? [] : [ref];
}

/** Declarative scan-narrowing policy for a static check whose input globs and reader identity are audited. */
export interface ScanSpec {
  /** Globs selecting every file whose content hash enters the narrowed scan digest. */
  readonly inputGlobs: readonly string[];
  /** Optional globs excluded from `inputGlobs` (e.g. fixture or test paths). */
  readonly excludeGlobs?: readonly string[];
  /** Optional exact invocation guard (rejects mutating flags like `--write` or `--rebaseline`). */
  readonly matchInvocation?: (ctx: StaticRunPaths, cmd: string, args: readonly string[]) => boolean;
  /** Optional reader identity pin; any unknown/changed reader digest fails closed (cache miss). */
  readonly reader?: ReaderPin;
  /** Optional pinned config files (`path -> "100644 <sha>"`) that must match verbatim. */
  readonly pinnedConfigs?: Readonly<Record<string, string>>;
  /** Keep `[path, mode]` for non-matching paths so existence/renames stay bound (default true). */
  readonly trackOtherPaths?: boolean;
  /** Optional git-history digest hook (returning null fails closed). */
  readonly historyDigest?: (ctx: StaticRunPaths, files: readonly string[], git: AsyncGitRunner) => Promise<string | null>;
}

/** Runtime-observed check specification: entry module and allowlisted child programs. */
export interface ObservedSpec {
  /** Relative path to the entry file that must be witnessed loaded during execution. */
  readonly entry: string;
  /** Allowlisted child command mapper: `""` when covered by kit facts, `"p"` for tracked paths, `null` to fail closed. */
  readonly program: (argv: readonly string[], inRoot: boolean) => string | null;
  /** Optional reader identity pin verified against the merge tree before reusing or storing an observed receipt. */
  readonly reader?: ReaderPin;
}

/** Indexed git tree (`git ls-tree -r -z`): blob mode+oid per path, directory listings, and tracked path-set hash. */
export interface TreeIndex {
  readonly regular: boolean;
  readonly blobs: ReadonlyMap<string, string>;
  readonly folders: ReadonlyMap<string, readonly string[]>;
  readonly paths: string;
}

const COMPARE_STR = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Parse `git ls-tree -r -z` output into a deterministic TreeIndex; marks `regular: false` on links/submodules/errors. */
export function treeIndex(listing: string): TreeIndex {
  const blobs = new Map<string, string>();
  const folders = new Map<string, string[]>();
  const enter = (path: string, what: string): void => {
    const cut = path.lastIndexOf('/');
    const dir = cut < 0 ? '' : path.slice(0, cut);
    const name = path.slice(cut + 1);
    const known = folders.get(dir);
    if (known === undefined) {
      folders.set(dir, [`${name} ${what}`]);
      if (dir !== '') enter(dir, 'dir');
    } else {
      known.push(`${name} ${what}`);
    }
  };
  let regular = listing.endsWith('\0') && !listing.includes('\uFFFD');
  for (const line of listing.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const path = tab < 0 ? '' : line.slice(tab + 1);
    const [mode = '', , sha = ''] = (tab < 0 ? '' : line.slice(0, tab)).split(' ');
    if (!/^100(?:644|755) blob [0-9a-f]{40}\t/.test(line) || !path || blobs.has(path)) regular = false;
    blobs.set(path, `${mode} ${sha}`);
    enter(path, mode);
  }
  return { regular, blobs, folders, paths: sha256([...blobs.keys()].toSorted(COMPARE_STR).join('\0')) };
}

/** Compute the deterministic SHA-256 identity digest of all tree blobs matching `readerGlobs` (or null if none match). */
export function computeReaderDigest(tree: TreeIndex, readerGlobs: readonly string[]): string | null {
  const matched: [string, string][] = [];
  for (const [path, blob] of tree.blobs) {
    if (readerGlobs.some((g) => globMatch(g, path))) matched.push([path, blob]);
  }
  if (matched.length === 0) return null;
  const sorted = matched.toSorted((a, b) => COMPARE_STR(a[0], b[0]));
  return sha256(JSON.stringify(sorted));
}

function verifyReaderPin(root: string, tree: TreeIndex, pin: ReaderPin | undefined, kitHead: string): string | null {
  if (pin === undefined) return '';
  const heads = auditedKitHeads(root, pin);
  if (heads !== null && !heads.includes(kitHead)) return null;
  const digest = computeReaderDigest(tree, pin.readerGlobs);
  if (digest === null || !pin.auditedDigests.includes(digest)) return null;
  return digest;
}

/** Narrow a static check's key to its audited reader identity and declared input globs; returns null to fail closed. */
export async function scanDigest(
  ctx: StaticRunPaths,
  id: string,
  cmd: string,
  args: readonly string[],
  tree: TreeIndex,
  spec: ScanSpec,
  kitHead: string,
  git: AsyncGitRunner,
): Promise<string | null> {
  if (!tree.regular) return null;
  if (spec.matchInvocation !== undefined && !spec.matchInvocation(ctx, cmd, args)) return null;
  const readerHash = verifyReaderPin(ctx.root, tree, spec.reader, kitHead);
  if (readerHash === null) return null;
  if (spec.pinnedConfigs !== undefined) {
    for (const [cfgPath, expectedBlob] of Object.entries(spec.pinnedConfigs)) {
      if (tree.blobs.get(cfgPath) !== expectedBlob) return null;
    }
  }
  const history = spec.historyDigest ? await spec.historyDigest(ctx, [...tree.blobs.keys()], git) : '';
  if (history === null) return null;
  const trackOther = spec.trackOtherPaths !== false;
  const matches = (path: string): boolean =>
    spec.inputGlobs.some((g) => globMatch(g, path))
    && !(spec.excludeGlobs?.some((g) => globMatch(g, path)) === true);
  const inputs: [string, string][] = [];
  for (const [path, blob] of [...tree.blobs.entries()].toSorted((a, b) => COMPARE_STR(a[0], b[0]))) {
    if (matches(path) || path === 'kit.lock' || /(?:^|\/)\.gitattributes$/.test(path)) {
      inputs.push([path, blob]);
    } else if (trackOther) {
      inputs.push([path, blob.slice(0, 6)]);
    }
  }
  return sha256(canonicalJson({ id, reader: readerHash, history, inputs }));
}

const PATHS_TOKEN = 'p';

/** Self-contained ESM preload that witnesses loaded modules, fs reads/listings/writes, and child processes. */
function buildObserverPreload(dir: string): string {
  const code = String.raw`
import fs from 'node:fs';
import cp from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const e = process.env, dir = ${JSON.stringify(dir)};
const add = fs.appendFileSync.bind(fs), put = fs.writeFileSync.bind(fs), mkd = fs.mkdirSync.bind(fs);
mkd(dir, { recursive: true });
const extra = dir + '/extra-' + process.pid;
const say = (o) => { try { add(extra, JSON.stringify(o) + '\n'); } catch { return; } };
const stripOwn = (opts) => opts.replace(/(?:^|\s)--import=data:text\/javascript,[^\s]*SISO_STATIC_OBS_DIR[^\s]*/g, '').trim();
if (e.SISO_STATIC_OBS_DIR !== dir) {
  const given = e.NODE_OPTIONS ?? '', cleaned = stripOwn(given);
  e.SISO_STATIC_OBS_DIR = dir;
  e.NODE_OPTIONS = ('--import=' + import.meta.url + ' ' + cleaned).trim();
  if (cleaned !== given) {
    say({ again: process.ppid });
    const r = cp.spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...e } });
    if (r.signal) process.kill(process.pid, r.signal);
    process.exit(r.status ?? 1);
  }
}
say({ watched: process.ppid });
const io = new Set(), tmps = new Set();
const toPath = (p) => (typeof p === 'string' ? p : Buffer.isBuffer(p) ? p.toString('utf8') : p instanceof URL ? fileURLToPath(p) : null);
const isWriteFlags = (f) => (typeof f === 'string' ? /[wa+]/.test(f) : typeof f === 'number' ? (f & 3) !== 0 : false);
const recIo = (k, p) => {
  const s = toPath(p);
  if (!s) return;
  const abs = resolve(s);
  if (abs === dir || abs.startsWith(dir + '/')) return;
  io.add(k + '\0' + abs);
};
const wrapFs = (obj, groups) => {
  for (const [k, names] of groups) for (const n of names) {
    const fn = Reflect.get(obj, n);
    if (typeof fn !== 'function') continue;
    Reflect.set(obj, n, Object.assign(function (...a) {
      const kind = (n === 'openSync' || n === 'open') && isWriteFlags(a[1]) ? 'w' : k;
      recIo(kind, a[0]);
      if (kind === 'w' && (n === 'renameSync' || n === 'rename' || n === 'copyFileSync' || n === 'copyFile')) recIo('w', a[1]);
      return Reflect.apply(fn, obj, a);
    }, fn));
  }
};
wrapFs(fs, [
  ['f', ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream', 'statSync', 'stat', 'lstatSync', 'lstat',
    'existsSync', 'accessSync', 'access', 'realpathSync', 'realpath']],
  ['l', ['readdirSync', 'readdir', 'opendirSync', 'opendir']],
  ['w', ['writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdir', 'rmSync', 'rm',
    'unlinkSync', 'unlink', 'renameSync', 'rename', 'copyFileSync', 'copyFile']],
  ['g', ['globSync', 'glob']],
]);
wrapFs(fs.promises, [
  ['f', ['readFile', 'open', 'stat', 'lstat', 'access', 'realpath']],
  ['l', ['readdir', 'opendir']],
  ['w', ['writeFile', 'appendFile', 'mkdir', 'rm', 'unlink', 'rename', 'copyFile']],
  ['g', ['glob']],
]);
const origMkdtemp = fs.mkdtempSync;
if (typeof origMkdtemp === 'function') {
  fs.mkdtempSync = Object.assign(function (...a) {
    const res = Reflect.apply(origMkdtemp, fs, a);
    if (typeof res === 'string') tmps.add(resolve(res));
    return res;
  }, origMkdtemp);
}
for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const real = Reflect.get(cp, n);
  if (typeof real !== 'function') continue;
  Reflect.set(cp, n, Object.assign(function (...a) {
    const opt = a.find((x, i) => i > 0 && x && typeof x === 'object' && !Array.isArray(x));
    const isNodeChild = a[0] === process.execPath || n === 'fork';
    const argv = n === 'exec' || n === 'execSync' || n === 'fork'
      ? [n, String(a[0])]
      : [String(a[0]), ...(Array.isArray(a[1]) ? a[1].map(String) : [])];
    if (isNodeChild) say({ nodeChild: true });
    if (!isNodeChild || n === 'fork' || (Array.isArray(a[1]) && a[1].includes('--test'))) {
      say({ program: argv, cwd: String(opt?.cwd ?? process.cwd()) });
    }
    return Reflect.apply(real, cp, a);
  }, real));
}
syncBuiltinESMExports();
registerHooks({
  resolve(s, c, next) {
    try {
      const r = next(s, c);
      if (r && typeof r.url === 'string' && r.url.startsWith('file://')) recIo('m', fileURLToPath(r.url));
      return r;
    } catch (err) {
      say({ unresolved: s });
      throw err;
    }
  },
});
process.on('exit', () => {
  const lines = [JSON.stringify({ h: { pid: process.pid, ppid: process.ppid } })];
  for (const t of tmps) lines.push(JSON.stringify({ tmp: t }));
  for (const entry of io) lines.push(JSON.stringify({ io: [entry, 'ok'] }));
  try { put(dir + '/obs-' + process.pid + '.jsonl', lines.join('\n') + '\n'); } catch { return; }
});
`;
  return `data:text/javascript,${encodeURIComponent(code)}`;
}

/** Build Node argv with the self-contained observer preload writing logs to `dir`. */
export const observedArgs = (dir: string, args: readonly string[]): string[] =>
  ['--import', buildObserverPreload(dir), ...args];

function inputIdentity(ctx: StaticRunPaths, probe: Pick<ObservedProbe, 'stamp'>, tree: TreeIndex, input: string): string | null {
  if (input === PATHS_TOKEN) return tree.paths;
  const kind = input.slice(0, 2);
  const path = input.slice(2);
  if (kind === 'o ') {
    const s = probe.stamp(unfoldPaths(ctx, path));
    return s === null ? 'absent' : foldPaths(ctx, s);
  }
  if ((kind !== 'f ' && kind !== 'l ') || path === '' || path === '.git' || path.startsWith('.git/')
    || IGNORED_OK.some((d) => `${path}/`.startsWith(d))) {
    return null;
  }
  for (let cut = path.indexOf('/'); cut > 0; cut = path.indexOf('/', cut + 1)) {
    if (tree.blobs.has(path.slice(0, cut))) return null;
  }
  const blob = tree.blobs.get(path);
  const entries = tree.folders.get(path);
  if (blob !== undefined) return kind === 'f ' && blob.startsWith('100') ? blob : null;
  if (entries !== undefined) return kind === 'f ' ? 'dir' : sha256(entries.toSorted(COMPARE_STR).join('\0'));
  return 'absent';
}

/** Compute digest of observed inputs in `tree` (plus optional reader pin); null if any input cannot be named cleanly. */
export function observedDigest(
  ctx: StaticRunPaths,
  probe: Pick<ObservedProbe, 'stamp'>,
  rest: { readonly kit: unknown; readonly env: unknown },
  tree: TreeIndex,
  inputs: readonly string[],
  readerPin?: ReaderPin,
  kitHead = '',
): string | null {
  const readerHash = verifyReaderPin(ctx.root, tree, readerPin, kitHead);
  if (readerHash === null) return null;
  const bound: [string, string][] = [];
  for (const item of inputs) {
    const val = inputIdentity(ctx, probe, tree, item);
    if (val === null) return null;
    bound.push([item, val]);
  }
  return sha256(canonicalJson({ observed: bound, reader: readerHash, today: ctx.today, ...rest }));
}

/** Detect an input that git treats as absent yet exists on disk (e.g. empty untracked directory). */
export const heldOutsideGit = (
  ctx: StaticRunPaths,
  probe: ObservedProbe,
  tree: TreeIndex,
  inputs: readonly string[],
): string | undefined => inputs.find(
  (item) => /^[fl] /.test(item)
    && inputIdentity(ctx, probe, tree, item) === 'absent'
    && probe.exists(join(ctx.root, item.slice(2))),
);

const spellings = (path: string): string[] => {
  if (path === '') return [];
  try { return [...new Set([path, realpathSync(path)])]; } catch { return [path]; }
};

const below = (path: string, dirs: readonly string[]): string | null => {
  for (const d of dirs) {
    if (path === d) return '';
    if (path.startsWith(`${d}/`)) return path.slice(d.length + 1);
  }
  return null;
};

interface ProcessLog {
  readonly pid: string;
  readonly ppid: string;
  readonly io: readonly (readonly [string, string])[];
  readonly tmp: readonly string[];
}

function readProcessLog(file: string): ProcessLog | null {
  const io: [string, string][] = [];
  const tmp: string[] = [];
  let head: unknown = null;
  try {
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      const parsed = parseJson(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      for (const [k, v] of Object.entries(parsed)) {
        if (k === 'h') { head ??= v; continue; }
        if (k === 'tmp') { tmp.push(String(v)); continue; }
        if (k === 'io') {
          if (!Array.isArray(v) || v.length !== 2) return null;
          io.push([String(v[0]), String(v[1])]);
          continue;
        }
        return null;
      }
    }
  } catch {
    return null;
  }
  if (typeof head !== 'object' || head === null) return null;
  const pid: unknown = Reflect.get(head, 'pid');
  const ppid: unknown = Reflect.get(head, 'ppid');
  return typeof pid === 'number' && typeof ppid === 'number'
    ? { pid: String(pid), ppid: String(ppid), io, tmp }
    : null;
}

function readExtraLogs(dir: string): ReadonlyMap<string, readonly unknown[]> | null {
  try {
    const map = new Map<string, readonly unknown[]>();
    for (const name of readdirSync(dir).filter((n) => n.startsWith('extra-'))) {
      const lines = readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean);
      map.set(name.slice(6), lines.map((l) => parseJson(l)));
    }
    return map;
  } catch {
    return null;
  }
}

function checkWitnesses(
  logs: readonly ProcessLog[],
  extras: ReadonlyMap<string, readonly unknown[]>,
  again: ReadonlySet<string>,
  programTargets: readonly string[],
): string | null {
  const logged = new Set(logs.map((l) => l.pid));
  const unwitnessed = [...extras.keys()].find((pid) => logged.has(pid) === again.has(pid))
    ?? [...logged].find((pid) => !extras.has(pid));
  if (unwitnessed !== undefined) return `process ${unwitnessed} was not observed whole`;
  const roots = logs.filter((l) => l.ppid === String(process.pid) || again.has(l.ppid));
  const sawCmd = roots.length === 1 && roots[0]?.io.some(([seen]) => programTargets.includes(seen)) === true;
  return sawCmd ? null : 'no observation of the command itself';
}

function checkExtraEvents(
  extras: ReadonlyMap<string, readonly unknown[]>,
  again: ReadonlySet<string>,
  kitDirs: readonly string[],
  rootDirs: readonly string[],
  spec: ObservedSpec,
  inputs: Set<string>,
): { readonly runners: readonly string[]; readonly nodeChildren: ReadonlyMap<string, number> } | { readonly why: string } {
  const runners: string[] = [];
  const nodeChildren = new Map<string, number>();
  for (const [pid, lines] of extras) {
    if (again.has(pid)) continue;
    for (const raw of lines) {
      if (typeof raw !== 'object' || raw === null) return { why: 'an observation that cannot be read' };
      if (Reflect.has(raw, 'watched')) continue;
      if (Reflect.has(raw, 'nodeChild')) {
        nodeChildren.set(pid, (nodeChildren.get(pid) ?? 0) + 1);
        continue;
      }
      const argv: unknown = Reflect.get(raw, 'program');
      if (!Array.isArray(argv)) return { why: `an import that was not found: ${JSON.stringify(raw)}` };
      const words = argv.map((a) => {
        const s = String(a);
        return below(s, kitDirs) === '' ? '<kit>' : s;
      });
      if (words[0] === process.execPath) {
        const okTestArgs = words.slice(1).every(
          (w) => w === '--test' || w === '--test-reporter-destination=stdout' || w === spec.entry
            || (w.startsWith('--test-reporter=') && below(w.slice('--test-reporter='.length), kitDirs) !== null),
        );
        if (!okTestArgs) return { why: `it starts node ${words.slice(1).join(' ').slice(0, 120)}` };
        runners.push(pid);
        continue;
      }
      const cwd = String(Reflect.get(raw, 'cwd') ?? '');
      const named = spec.program(words, rootDirs.includes(cwd));
      if (named === null) return { why: `it starts ${words.join(' ').slice(0, 120)}` };
      if (named !== '') inputs.add(named);
    }
  }
  return { runners, nodeChildren };
}

/** Extract sorted observed input descriptors from `dir`, or `{ why }` when the run cannot be narrowed fail-closed. */
export function observedInputs(
  ctx: StaticRunPaths,
  dir: string,
  spec: ObservedSpec,
  args: readonly string[],
): readonly string[] | { readonly why: string } {
  const rootDirs = spellings(ctx.root);
  const kitDirs = spellings(ctx.kit);
  const inputs = new Set<string>();
  const logs: ProcessLog[] = [];
  const modPaths = (file: string): string[] => rootDirs.map((r) => `m\0${join(r, file)}`);
  for (const name of readdirSync(dir).filter((n) => !n.startsWith('extra-'))) {
    const log = readProcessLog(join(dir, name));
    if (log === null) return { why: 'an observation that cannot be read' };
    logs.push(log);
  }
  const extras = readExtraLogs(dir);
  if (extras === null) return { why: 'an observation that cannot be read' };
  const again = new Set(
    [...extras]
      .filter(([, lines]) => lines.length === 1 && typeof lines[0] === 'object' && lines[0] !== null
        && Reflect.get(lines[0], 'again') === process.pid)
      .map(([pid]) => pid),
  );
  const witnessWhy = checkWitnesses(logs, extras, again, modPaths(args[0] ?? ''));
  if (witnessWhy !== null) return { why: witnessWhy };
  const entryPaths = modPaths(spec.entry);
  if (!logs.some((l) => l.io.some(([seen]) => entryPaths.includes(seen)))) {
    return { why: `no observation of ${spec.entry}` };
  }
  const ev = checkExtraEvents(extras, again, kitDirs, rootDirs, spec, inputs);
  if ('why' in ev) return ev;
  const logged = new Set(logs.map((l) => l.pid));
  const testWorkers = new Set(
    logs.map((l) => l.ppid).filter((pid) => pid !== String(process.pid) && !again.has(pid) && !logged.has(pid)),
  );
  if (testWorkers.size !== ev.runners.length) return { why: 'a test runner left no log of its test file' };
  const scratchDirs = logs.flatMap((l) => l.tmp);
  for (const l of logs) {
    const expectedChildren = ev.nodeChildren.get(l.pid) ?? 0;
    const observedChildren = logs.filter((k) => k.ppid === l.pid).length
      + ev.runners.filter((pid) => pid === l.pid).length;
    if (observedChildren < expectedChildren) return { why: 'a node child left no log' };
    for (const [seen, status] of l.io) {
      const kind = seen.slice(0, 1);
      const path = seen.slice(2);
      const rel = below(path, rootDirs);
      if (status === 'CHANGED' || status === 'error' || status === 'denied') return { why: `${path} was ${status}` };
      if (kind === 'w') {
        if (below(path, scratchDirs) === null) return { why: `it writes ${path}` };
        continue;
      }
      if (kind !== 'm' && kind !== 'f' && kind !== 'l') return { why: `it globs ${path}` };
      if (rel === null) {
        if (kitDirs.length > 0 && below(path, kitDirs) !== null) continue;
        if (kind !== 'f') return { why: `it ${kind === 'm' ? 'loads' : 'lists'} ${path}` };
        inputs.add(`o ${foldPaths(ctx, path)}`);
        continue;
      }
      if (rel === '' && kind === 'f') continue;
      inputs.add(`${kind === 'l' ? 'l' : 'f'} ${rel}`);
      if (kind === 'm') {
        const segs = rel.split('/');
        for (let i = 0; i < segs.length; i++) {
          inputs.add(`f ${[...segs.slice(0, i), 'package.json'].join('/')}`);
        }
      }
    }
  }
  return [...inputs].toSorted(COMPARE_STR);
}

const SCOPES_READ = 16;

/** Read up to 16 newest observed input scopes previously stored for `id`. */
export function readScopes(dir: string, id: string): string[][] {
  try {
    return readdirSync(dir)
      .filter((n) => n.startsWith(`scope-${id}-`) && n.endsWith('.json'))
      .map((n) => ({ n, at: statSync(join(dir, n)).mtimeMs }))
      .toSorted((a, b) => b.at - a.at)
      .slice(0, SCOPES_READ)
      .flatMap(({ n }) => {
        const parsed = parseJson(readFileSync(join(dir, n), 'utf8'));
        return Array.isArray(parsed) && parsed.length > 0 && parsed.every((x) => typeof x === 'string')
          ? [parsed]
          : [];
      });
  } catch {
    return [];
  }
}

/** Atomically store an observed input scope list for `id`. */
export const writeScope = (dir: string, id: string, inputs: readonly string[]): boolean =>
  writeWholeJson(dir, `scope-${id}-${sha256(inputs.join('\0')).slice(0, 32)}`, inputs);
