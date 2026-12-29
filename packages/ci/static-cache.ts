// Content-addressed pass-only cache for static CI checks with observed-input & audited-reader cross-PR replay (S2-02).
// Tier 1 (whole-tree): replays identical clean merge trees across retries or moved refs (for tree-only checks).
// Tier 2 (cross-PR): replays across different merge trees when either runtime-observed inputs (`ObservedSpec`)
// or audited reader-pinned declared globs (`ScanSpec`) are unchanged.
// Fail-closed: dirty/untracked/ignored files, unknown/changed reader fingerprints, failed or timed-out runs,
// aborted runs, post-run tree mutations, or tampered receipts NEVER replay or store a pass.
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseJson, readBedrockCi, sha256, type CiCheck } from '../contract/contract.api.ts';
import { BEDROCK_SIBLINGS, bedrockCheckId } from './bedrock-checks.ts';
import { nativeTools, resolveNativeBinary } from '../host/native-bin.api.ts';
import { canonicalJson } from './proof-passport.ts';
import {
  computeReaderDigest, foldPaths, heldOutsideGit, IGNORED_OK, observedArgs, observedDigest, observedInputs,
  readBedrockRef, readScopes, sameArgs, scanDigest, treeIndex, writeScope, writeWholeJson,
  type AsyncGitRunner, type ObservedSpec, type ScanSpec, type TreeIndex,
} from './static-cache-observed.ts';

export const STATIC_CACHE_SCHEMA = 'siso.static-cache/3';

/** Whole-tree static checks whose verdict depends solely on the merge tree (not base/head refs). */
export const DEFAULT_TREE_ONLY_CHECKS: ReadonlySet<string> = new Set([
  'typecheck',
  'knip',
  'structural-gates',
  'wire-graph',
  'repo-topology',
  'wildcard-barrels',
]);

/** Environment variables that only locate caches or shared pools and never alter a static verdict. */
export const DEFAULT_VOLATILE_ENV: ReadonlySet<string> = new Set([
  'NODE_COMPILE_CACHE',
  'SISO_PG_POOL_SOCK',
  'SISO_MAIN_CHECK',
  'SISO_TSBUILDINFO_DIR',
  'SISO_TSBUILDINFO_WRITE',
  'SISO_TEST_CAS_DIR',
  'SISO_TEST_CAS',
  'SISO_PG_SNAP_DIR',
  'SISO_PG_POOL_SHARDS',
]);

/** Host tools that static checks may invoke. The first on PATH (realpath:size:mtimeMs) enters the key; of our own `siso-*` binaries
 *  also the bytes of the one that checks really start, which is seldom on PATH. One that is not installed is null. */
export const DEFAULT_PATH_TOOLS: readonly string[] = [
  'git', 'sh', 'bash', 'python3', 'actionlint', 'zizmor', 'dotenv-linter', 'betterleaks',
  'gitleaks', 'osv-scanner', 'squawk', 'pgfence', 'semgrep', 'sqlfluff', 'shellcheck',
  'hadolint', 'typos', 'trivy', 'oxlint', 'tsgo', 'tsgolint', 'ast-grep', 'knip', 'tsc',
  'siso-fast-gates', 'siso-fast-cas', 'siso-sqlcheck', 'siso-seam-xray', 'siso-pg-proxy', 'siso-git-guard', 'siso-leak-scan',
  'siso-oss-check-native',
];


const MUTATING_FLAGS: ReadonlySet<string> = new Set([
  '--rebaseline', '--write', '--write-baseline', '--fix', '--rewrite', '--update-all',
]);


/** Result of running a single static check command. */
export interface StaticExecResult {
  readonly code: number | null;
  readonly tail: string;
  readonly ms: number;
  readonly timedOut: boolean;
}

/** Command executor wrapped by `staticCacheExec`. */
export type StaticExecFn = (
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<StaticExecResult>;

/** Execution context describing the cache directory, materialized tree, refs, kit, and UTC day. */
export interface StaticCacheContext {
  readonly dir: string;
  readonly root: string;
  readonly tree: string;
  readonly base: string;
  readonly head: string;
  readonly work: string;
  readonly kit: string;
  readonly today: string;
}

/** Host probe abstraction for git, filesystem, and environment inspection. */
export interface StaticProbe {
  readonly git: (dir: string, args: readonly string[]) => string | null;
  readonly gitAsync?: (dir: string, args: readonly string[], signal?: AbortSignal) => Promise<string | null>;
  readonly read: (file: string) => Buffer | null;
  readonly exists: (path: string) => boolean;
  readonly stamp: (path: string) => string | null;
  readonly env: () => Readonly<Record<string, string | undefined>>;
}

/** Policy configuring which checks are cacheable, tree-only, runtime-observed, or scan-narrowed. */
export interface StaticCheckPolicy {
  readonly checkId?: (cmd: string, args: readonly string[]) => string | null;
  readonly treeOnlyChecks?: ReadonlySet<string>;
  readonly observedSpecs?: ReadonlyMap<string, ObservedSpec>;
  readonly scanSpecs?: ReadonlyMap<string, ScanSpec>;
  readonly volatileEnv?: ReadonlySet<string>;
  readonly pathTools?: readonly string[];
  readonly requireKit?: boolean;
  readonly siblingKits?: readonly string[];
}

export type InputState =
  | { readonly ok: true; readonly digest: string }
  | { readonly ok: false; readonly why: string };

export interface StaticCacheStats {
  readonly hits: string[];
  readonly stored: string[];
  readonly misses: { readonly id: string; readonly why: string }[];
}

export interface StaticCacheExecOptions {
  readonly probe?: StaticProbe;
  readonly log?: (line: string) => void;
  readonly stats?: StaticCacheStats;
  readonly maxProbes?: number;
  readonly policy?: StaticCheckPolicy;
}

/** Only exact, explicitly cacheable commands in a consumer plan are eligible. */
export function configuredCheckId(checks: readonly CiCheck[], cmd: string, args: readonly string[]): string | null {
  if (args.some((a) => MUTATING_FLAGS.has(a) || a === '--changed')) return null;
  return checks.find((c) => c.cache && sameArgs(c.cmd, [cmd, ...args]))?.name ?? null;
}

/** Default static-check classifier recognizing standard read-only Bedrock checks and refusing mutating invocations. */
export function defaultStaticCheckId(cmd: string, args: readonly string[]): string | null {
  if (args.some((a) => MUTATING_FLAGS.has(a))) return null;
  const bin = basename(cmd);
  if (bin === 'ast-grep') return args[0] === 'scan' ? 'ast-grep' : null;
  if (bin === 'oxlint') return args.includes('--type-aware') ? 'oxlint-typeaware' : 'oxlint';
  if (bin === 'knip') return 'knip';
  if (bin === 'tsgo' || bin === 'tsc') return args.includes('--noEmit') || args.includes('-p') ? 'typecheck' : null;
  return bedrockCheckId(cmd, args);
}

/** True when a check invocation depends solely on the merge tree (not base/head git refs). */
export function isTreeOnlyCheck(
  id: string,
  args: readonly string[] = [],
  policy: StaticCheckPolicy = {},
): boolean {
  const treeOnly = policy.treeOnlyChecks ?? DEFAULT_TREE_ONLY_CHECKS;
  if (treeOnly.has(id)) return true;
  return (id === 'oxlint' || id === 'oxlint-typeaware') && args.length > 0 && !args.includes('--changed');
}

const gitProbeEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'],
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
  TZ: 'UTC',
});

function realGitAsync(dir: string, args: readonly string[], signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolveDone) => {
    execFile(
      'git',
      ['-c', `safe.directory=${dir}`, '-C', dir, ...args],
      { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 30_000, env: gitProbeEnv(), ...(signal ? { signal } : {}) },
      (err, stdout) => { resolveDone(err ? null : stdout); },
    );
  });
}

export const realStaticProbe: StaticProbe = {
  git: (dir, args) => {
    const r = spawnSync('git', ['-c', `safe.directory=${dir}`, '-C', dir, ...args], {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      timeout: 30_000,
      env: gitProbeEnv(),
    });
    return r.status === 0 && !r.error ? r.stdout : null;
  },
  read: (file) => {
    try { return readFileSync(file); } catch { return null; }
  },
  exists: (path) => existsSync(path),
  stamp: (path) => {
    try {
      const real = realpathSync(path);
      const s = statSync(real);
      return `${real}:${String(s.size)}:${String(s.mtimeMs)}`;
    } catch {
      return null;
    }
  },
  env: () => process.env,
};

function statusProblem(status: string | null): string | null {
  if (status === null) return 'git status failed';
  for (const entry of status.split('\0').filter(Boolean)) {
    const path = entry.slice(3);
    if (entry.startsWith('!! ') && IGNORED_OK.some((d) => path.startsWith(d))) continue;
    const label = entry.startsWith('!! ') ? 'ignored' : entry.startsWith('?? ') ? 'untracked' : 'changed';
    return `${label} file ${path}`;
  }
  return null;
}

const STATUS_ARGS: readonly string[] = [
  'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--no-renames',
];

function treeProblem(ctx: StaticCacheContext, probe: StaticProbe): string | null {
  const tree = probe.git(ctx.root, ['rev-parse', '--verify', 'HEAD^{tree}']);
  if (tree === null || tree.trim() !== ctx.tree) return 'the checkout is not the merge tree';
  return statusProblem(probe.git(ctx.root, STATUS_ARGS));
}

type AsyncGit = (dir: string, args: readonly string[], signal?: AbortSignal) => Promise<string | null>;

async function treeProblemAsync(ctx: StaticCacheContext, git: AsyncGit, signal?: AbortSignal): Promise<string | null> {
  const tree = await git(ctx.root, ['rev-parse', '--verify', 'HEAD^{tree}'], signal);
  if (tree === null || tree.trim() !== ctx.tree) return 'the checkout is not the merge tree';
  return statusProblem(await git(ctx.root, STATUS_ARGS, signal));
}

interface KitFactsValue {
  readonly kitHead: string;
  readonly installed: string;
  readonly tools: readonly (readonly [string, string | null])[];
}
type KitFactsResult = { readonly facts: KitFactsValue } | { readonly why: string };

const digests = new Map<string, { readonly stamp: string; readonly digest: string }>();
function bytesOf(path: string): string {
  const real = realpathSync(path), s = statSync(real, { bigint: true });
  const stamp = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':'), hit = digests.get(real);
  if (hit?.stamp === stamp) return hit.digest;
  const digest = sha256(readFileSync(real));
  digests.set(real, { stamp, digest });
  return digest;
}
/** The native binary a check would start, by its bytes: from its override, the shared folder or the crate's own build. */
function nativeStamp(name: string, env: NodeJS.ProcessEnv): string | null {
  const tool = nativeTools.find((t) => t === name);
  if (tool === undefined) return null;
  try {
    const path = resolveNativeBinary(tool, { env });
    return path === null ? null : `${path}:${bytesOf(path)}`;
  } catch (error) { // there, and refused: the check fails on it too, and its key must not be that of a machine without it
    return `refused: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function pathToolStamps(probe: StaticProbe, tools: readonly string[]): readonly (readonly [string, string | null])[] {
  const env = probe.env();
  const dirs = (env['PATH'] ?? '').split(delimiter).filter(Boolean);
  return tools.map((t) => {
    const found = [dirs.map((d) => probe.stamp(join(d, t))).find((s) => s !== null) ?? null, nativeStamp(t, env)].filter((s) => s !== null);
    return [t, found.length === 0 ? null : found.join('|')];
  });
}

function finishKitFacts(
  ctx: StaticCacheContext,
  probe: StaticProbe,
  head: string,
  tools: readonly string[],
  siblings: readonly string[] = BEDROCK_SIBLINGS,
): KitFactsResult {
  const installed = probe.read(join(ctx.kit, 'node_modules/.package-lock.json'));
  if (installed === null) return { why: 'the kit has no node_modules/.package-lock.json' };
  for (const sib of siblings) {
    if (probe.exists(join(ctx.root, '..', sib))) return { why: `a sibling ../${sib} kit checkout exists` };
  }
  return { facts: { kitHead: head, installed: sha256(installed), tools: pathToolStamps(probe, tools) } };
}

function kitFacts(
  ctx: StaticCacheContext,
  probe: StaticProbe,
  policy: StaticCheckPolicy,
  lockRaw?: Buffer | null,
): KitFactsResult {
  const tools = policy.pathTools ?? DEFAULT_PATH_TOOLS;
  if (policy.requireKit === false || ctx.kit === '') {
    return { facts: { kitHead: '', installed: '', tools: pathToolStamps(probe, tools) } };
  }
  const ref = readBedrockRef(lockRaw !== undefined ? lockRaw : probe.read(join(ctx.root, 'kit.lock')));
  if (ref === null) return { why: 'kit.lock has no bedrockRef' };
  const head = probe.git(ctx.kit, ['rev-parse', '--verify', 'HEAD']);
  if (head === null || head.trim() !== ref) return { why: 'the kit is not at kit.lock bedrockRef' };
  const dirty = probe.git(ctx.kit, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (dirty === null || dirty !== '') return { why: 'the kit work tree is not clean' };
  return finishKitFacts(ctx, probe, head.trim(), tools, policy.siblingKits);
}

async function kitFactsAsync(
  ctx: StaticCacheContext,
  probe: StaticProbe,
  git: AsyncGit,
  policy: StaticCheckPolicy,
  lockRaw?: Buffer | null,
  signal?: AbortSignal,
): Promise<KitFactsResult> {
  const tools = policy.pathTools ?? DEFAULT_PATH_TOOLS;
  if (policy.requireKit === false || ctx.kit === '') {
    return { facts: { kitHead: '', installed: '', tools: pathToolStamps(probe, tools) } };
  }
  const ref = readBedrockRef(lockRaw !== undefined ? lockRaw : probe.read(join(ctx.root, 'kit.lock')));
  if (ref === null) return { why: 'kit.lock has no bedrockRef' };
  const head = await git(ctx.kit, ['rev-parse', '--verify', 'HEAD'], signal);
  if (head === null || head.trim() !== ref) return { why: 'the kit is not at kit.lock bedrockRef' };
  const dirty = await git(ctx.kit, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], signal);
  if (dirty === null || dirty !== '') return { why: 'the kit work tree is not clean' };
  return finishKitFacts(ctx, probe, head.trim(), tools, policy.siblingKits);
}

function validateContext(ctx: StaticCacheContext): string | null {
  if (!/^[0-9a-f]{40}$/.test(ctx.tree) || !/^[0-9a-f]{40}$/.test(ctx.base) || !/^[0-9a-f]{40}$/.test(ctx.head)) {
    return 'no full tree, base and head SHAs';
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ctx.today)) return 'no UTC day';
  return null;
}

const envFacts = (ctx: Pick<StaticCacheContext, 'root' | 'work' | 'kit' | 'today'>, probe: StaticProbe, volatile: ReadonlySet<string>): string[][] =>
  Object.entries(probe.env())
    .filter(([k, v]) => v !== undefined && !volatile.has(k))
    .map(([k, v]) => [k, foldPaths(ctx, v ?? '')])
    .toSorted(([a = ''], [b = '']) => (a < b ? -1 : a > b ? 1 : 0));

function hashInputState(
  ctx: StaticCacheContext,
  probe: StaticProbe,
  kitFactsValue: KitFactsValue,
  includeRefs: boolean,
  volatile: ReadonlySet<string>,
): InputState {
  const env = envFacts(ctx, probe, volatile);
  const payload = includeRefs
    ? { tree: ctx.tree, base: ctx.base, head: ctx.head, today: ctx.today, kit: kitFactsValue, env }
    : { tree: ctx.tree, today: ctx.today, kit: kitFactsValue, env };
  return { ok: true, digest: sha256(canonicalJson(payload)) };
}

/** Hash every non-argv input a static check observes; returns `{ ok: false, why }` when fail-closed. */
export function inputState(
  ctx: StaticCacheContext,
  probe: StaticProbe = realStaticProbe,
  id?: string,
  policy: StaticCheckPolicy = {},
): InputState {
  const bad = validateContext(ctx);
  if (bad !== null) return { ok: false, why: bad };
  const tree = treeProblem(ctx, probe);
  if (tree !== null) return { ok: false, why: tree };
  const kit = kitFacts(ctx, probe, policy);
  if ('why' in kit) return { ok: false, why: kit.why };
  const treeOnly = policy.treeOnlyChecks ?? DEFAULT_TREE_ONLY_CHECKS;
  const includeRefs = id === undefined || !treeOnly.has(id);
  return hashInputState(ctx, probe, kit.facts, includeRefs, policy.volatileEnv ?? DEFAULT_VOLATILE_ENV);
}

/** Compute the 64-hex content-addressed cache key for a check invocation and input digest. */
export function cacheKey(
  ctx: Pick<StaticCacheContext, 'root' | 'work' | 'kit' | 'today'>,
  id: string,
  cmd: string,
  args: readonly string[],
  digest: string,
): string {
  return sha256(canonicalJson({
    schema: STATIC_CACHE_SCHEMA,
    id,
    cmd: foldPaths(ctx, cmd),
    args: args.map((a) => foldPaths(ctx, a)),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    inputs: digest,
  }));
}

/** Local edits have no git tree id. Bind their content, toolchain and environment to the same receipt format,
 * then let the caller authenticate this public digest with its shared worktree key. */
export function localStaticKey(root: string, content: string, env: NodeJS.ProcessEnv, runner: string) {
  const ctx = { root, work: root, kit: '', today: new Date().toISOString().slice(0, 10) };
  const probe = { ...realStaticProbe, env: () => env };
  const installed = probe.read(join(root, 'node_modules/.package-lock.json'));
  const digest = sha256(canonicalJson({
    content, runner, today: ctx.today, env: envFacts(ctx, probe, new Set()), tools: pathToolStamps(probe, DEFAULT_PATH_TOOLS),
    installed: installed && sha256(installed),
  }));
  return (id: string, [cmd = '', ...args]: readonly string[]): string =>
    cacheKey(ctx, id, cmd, args, digest);
}

const receiptChecksum = (key: string, id: string, ms: number): string =>
  sha256(canonicalJson({ schema: STATIC_CACHE_SCHEMA, key, id, ms }));

/** True only for an intact, uncorrupted passing receipt matching `key` and `id`. */
export function readReceipt(dir: string, key: string, id: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(key)) return false;
  let doc: unknown;
  try {
    doc = parseJson(readFileSync(join(dir, `${key}.json`), 'utf8'));
  } catch {
    return false;
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return false;
  const ms: unknown = Reflect.get(doc, 'ms');
  return Reflect.get(doc, 'schema') === STATIC_CACHE_SCHEMA
    && Reflect.get(doc, 'key') === key
    && Reflect.get(doc, 'id') === id
    && typeof ms === 'number'
    && Number.isFinite(ms)
    && Reflect.get(doc, 'sum') === receiptChecksum(key, id, ms);
}

/** Atomically store a passing check receipt (callers must NEVER call this on failed/timed-out runs). */
export function writeReceipt(dir: string, key: string, id: string, ms: number): boolean {
  const rounded = Math.round(ms);
  return writeWholeJson(dir, key, {
    schema: STATIC_CACHE_SCHEMA,
    key,
    id,
    ms: rounded,
    sum: receiptChecksum(key, id, rounded),
  });
}

/** Remove receipts and scope files older than `maxAgeMs` (default 48h). */
export function pruneReceipts(dir: string, now: number, maxAgeMs = 2 * 86_400_000): number {
  let dropped = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > maxAgeMs) {
        rmSync(file, { force: true });
        dropped++;
      }
    } catch {
      continue;
    }
  }
  return dropped;
}

function limitGit(raw: AsyncGit, maxInFlight: number): AsyncGit {
  const cap = Math.max(1, Math.floor(maxInFlight));
  let active = 0;
  const waiters: (() => boolean)[] = [];
  const acquire = (signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted) return Promise.resolve(false);
    if (active < cap) { active++; return Promise.resolve(true); }
    return new Promise((resolveAcquire) => {
      const onAbort = (): void => {
        const idx = waiters.indexOf(wake);
        if (idx >= 0) waiters.splice(idx, 1);
        resolveAcquire(false);
      };
      const wake = (): boolean => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (signal?.aborted) { resolveAcquire(false); return false; }
        resolveAcquire(true);
        return true;
      };
      waiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  const drain = (): void => {
    while (active < cap) {
      const next = waiters.shift();
      if (!next) break;
      if (next()) active++;
    }
  };
  return async (dir, args, signal) => {
    if (!(await acquire(signal))) return null;
    try { return await raw(dir, args, signal); } finally { active--; drain(); }
  };
}

/** Wrap a command executor with fail-closed whole-tree + observed-input/audited-scan cross-PR pass caching. */
export function staticCacheExec(
  inner: StaticExecFn,
  ctx: StaticCacheContext,
  opts: StaticCacheExecOptions = {},
): StaticExecFn {
  const probe = opts.probe ?? realStaticProbe;
  const log = opts.log ?? ((): void => undefined);
  const stats = opts.stats;
  const plan = opts.policy?.checkId ? null : readBedrockCi(ctx.root);
  const policy: StaticCheckPolicy = { ...(plan ? { siblingKits: [] } : {}), ...opts.policy };
  const classify = policy.checkId ?? (plan
    ? (cmd: string, args: readonly string[]) => configuredCheckId(plan.steps, cmd, args)
    : defaultStaticCheckId);
  const volatile = policy.volatileEnv ?? DEFAULT_VOLATILE_ENV;
  const observedMap = policy.observedSpecs ?? new Map<string, ObservedSpec>();
  const scanMap = policy.scanSpecs ?? new Map<string, ScanSpec>();
  const rawGit: AsyncGit = probe.gitAsync
    ?? (probe.git === realStaticProbe.git ? realGitAsync : async (dir, args) => probe.git(dir, args));
  const git = limitGit(rawGit, opts.maxProbes ?? 2);

  let cachedKit: { readonly key: string; readonly value: { readonly facts: KitFactsValue } } | null = null;
  let inFlightKit: { readonly key: string; readonly promise: Promise<KitFactsResult> } | null = null;
  const resolveKit = async (c: StaticCacheContext, signal?: AbortSignal): Promise<KitFactsResult> => {
    const lock = policy.requireKit === false || c.kit === '' ? null : probe.read(join(c.root, 'kit.lock'));
    const k = `${c.kit}\0${probe.env()['PATH'] ?? ''}\0${lock === null ? '' : lock.toString('utf8')}`;
    if (cachedKit !== null && cachedKit.key === k) return cachedKit.value;
    if (inFlightKit !== null && inFlightKit.key === k) return inFlightKit.promise;
    const promise = kitFactsAsync(c, probe, git, policy, lock, signal).then((got) => {
      if ('facts' in got) cachedKit = { key: k, value: got };
      if (inFlightKit?.promise === promise) inFlightKit = null;
      return got;
    }, (err: unknown) => {
      if (inFlightKit?.promise === promise) inFlightKit = null;
      throw err;
    });
    inFlightKit = { key: k, promise };
    return promise;
  };

  let listing: Promise<TreeIndex | null> | null = null;
  const getTree = (signal?: AbortSignal): Promise<TreeIndex | null> => {
    const got = listing ??= git(ctx.root, ['ls-tree', '-r', '-z', ctx.tree], signal)
      .then((out) => (out === null ? null : treeIndex(out)));
    return got.then((t) => {
      if (t === null && listing === got) listing = null;
      return t;
    });
  };

  const stateAsync = async (includeRefs: boolean, signal?: AbortSignal): Promise<InputState> => {
    const bad = validateContext(ctx);
    if (bad !== null) return { ok: false, why: bad };
    if (signal?.aborted) return { ok: false, why: 'aborted' };
    const problem = await treeProblemAsync(ctx, git, signal);
    if (problem !== null) return { ok: false, why: problem };
    const kit = await resolveKit(ctx, signal);
    if ('why' in kit) return { ok: false, why: kit.why };
    return hashInputState(ctx, probe, kit.facts, includeRefs, volatile);
  };

  const computeObservedKeys = async (
    id: string,
    cmd: string,
    args: readonly string[],
    spec: ObservedSpec,
    scopes: readonly (readonly string[])[],
    signal?: AbortSignal,
  ): Promise<string[]> => {
    const index = scopes.length === 0 ? null : await getTree(signal);
    const kit = await resolveKit(ctx, signal);
    if (index === null || 'why' in kit) return [];
    const rest = { kit: kit.facts, env: envFacts(ctx, probe, volatile) };
    return scopes.flatMap((scope) => {
      const d = observedDigest(ctx, probe, rest, index, scope, spec.reader, kit.facts.kitHead);
      return d === null ? [] : [cacheKey(ctx, id, cmd, args, d)];
    });
  };

  return async (cmd, args, cwd, timeoutMs, signal): Promise<StaticExecResult> => {
    const id = cwd === ctx.root ? classify(cmd, args) : null;
    if (id === null || signal?.aborted) return inner(cmd, args, cwd, timeoutMs, signal);
    const t0 = performance.now();
    const includeRefs = !isTreeOnlyCheck(id, args, policy);
    const before = await stateAsync(includeRefs, signal);
    if (signal?.aborted) return inner(cmd, args, cwd, timeoutMs, signal);
    if (!before.ok) {
      stats?.misses.push({ id, why: before.why });
      log(`static-cache: ${id} runs (not cacheable: ${before.why})\n`);
      return inner(cmd, args, cwd, timeoutMs, signal);
    }
    const wholeKey = cacheKey(ctx, id, cmd, args, before.digest);
    if (readReceipt(ctx.dir, wholeKey, id)) {
      stats?.hits.push(id);
      log(`static-cache: ${id} replayed the pass for key ${wholeKey.slice(0, 12)}\n`);
      return { code: 0, tail: '', ms: Math.round(performance.now() - t0), timedOut: false };
    }
    const keepPass = async (
      res: StaticExecResult,
      more?: (r: StaticExecResult) => Promise<void>,
    ): Promise<StaticExecResult> => {
      if (res.code !== 0 || res.timedOut || signal?.aborted) return res;
      const after = await stateAsync(includeRefs, signal);
      if (!signal?.aborted && after.ok && after.digest === before.digest && writeReceipt(ctx.dir, wholeKey, id, res.ms)) {
        stats?.stored.push(id);
        await more?.(res);
      } else {
        const why = signal?.aborted ? 'aborted' : after.ok ? 'the input moved while it ran' : after.why;
        stats?.misses.push({ id, why });
      }
      return res;
    };

    const obsSpec = observedMap.get(id);
    if (obsSpec !== undefined) {
      const scopes = readScopes(ctx.dir, id);
      const replay = (await computeObservedKeys(id, cmd, args, obsSpec, scopes, signal))
        .find((k) => readReceipt(ctx.dir, k, id));
      if (signal?.aborted) return inner(cmd, args, cwd, timeoutMs, signal);
      if (replay !== undefined) {
        stats?.hits.push(id);
        log(`static-cache: ${id} replayed the pass for key ${replay.slice(0, 12)}: every input it read is unchanged\n`);
        return { code: 0, tail: '', ms: Math.round(performance.now() - t0), timedOut: false };
      }
      const obsDir = mkdtempSync(join(tmpdir(), 'static-cache-obs-'));
      try {
        const res = await inner(cmd, observedArgs(obsDir, args), cwd, timeoutMs, signal);
        return await keepPass(res, async (r) => {
          const inputs = observedInputs(ctx, obsDir, obsSpec, args);
          const [scoped] = 'why' in inputs ? [] : await computeObservedKeys(id, cmd, args, obsSpec, [inputs], signal);
          const index = scoped === undefined ? null : await getTree(signal);
          const why = 'why' in inputs
            ? inputs.why
            : signal?.aborted
              ? 'aborted'
              : scoped === undefined || index === null
                ? 'an input or reader identity could not be pinned'
                : heldOutsideGit(ctx, probe, index, inputs);
          if (why !== undefined) {
            log(`static-cache: ${id} is kept for this tree only (${why})\n`);
          } else if (!('why' in inputs) && scoped !== undefined && writeReceipt(ctx.dir, scoped, id, r.ms)) {
            writeScope(ctx.dir, id, inputs);
          }
        });
      } finally {
        rmSync(obsDir, { recursive: true, force: true });
      }
    }

    const scanSpec = scanMap.get(id);
    if (scanSpec !== undefined) {
      const kit = await resolveKit(ctx, signal);
      const index = 'why' in kit ? null : await getTree(signal);
      const runGit: AsyncGitRunner = (q) => git(ctx.root, q, signal);
      const scan = index === null || 'why' in kit
        ? null
        : await scanDigest(ctx, id, cmd, args, index, scanSpec, kit.facts.kitHead, runGit);
      if (scan === null || 'why' in kit || signal?.aborted) {
        return keepPass(await inner(cmd, args, cwd, timeoutMs, signal));
      }
      const digest = sha256(canonicalJson({ scan, kit: kit.facts, today: ctx.today, env: envFacts(ctx, probe, volatile) }));
      const scoped = cacheKey(ctx, id, cmd, args, digest);
      if (readReceipt(ctx.dir, scoped, id)) {
        stats?.hits.push(id);
        log(`static-cache: ${id} replayed the pass for key ${scoped.slice(0, 12)}: scan inputs unchanged\n`);
        return { code: 0, tail: '', ms: Math.round(performance.now() - t0), timedOut: false };
      }
      return keepPass(await inner(cmd, args, cwd, timeoutMs, signal), async (r) => {
        writeReceipt(ctx.dir, scoped, id, r.ms);
      });
    }

    return keepPass(await inner(cmd, args, cwd, timeoutMs, signal));
  };
}

const CLI_USAGE = 'usage: siso ci static-cache <status|prune|reader-digest|check-key> [options]\n';

/** CLI handler for `siso ci static-cache`. */
export function staticCacheMain(
  argv: readonly string[],
  repo: string,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    out(CLI_USAGE);
    return sub ? 0 : 2;
  }
  try {
    if (sub === 'status') {
      const { values } = parseArgs({ args: [...rest], options: { dir: { type: 'string' } } });
      if (!values.dir) { err('usage: siso ci static-cache status --dir DIR\n'); return 2; }
      const dir = resolve(repo, values.dir);
      const names = existsSync(dir) ? readdirSync(dir) : [];
      const receipts = names.filter((n) => /^[0-9a-f]{64}\.json$/.test(n)).length;
      const scopes = names.filter((n) => n.startsWith('scope-') && n.endsWith('.json')).length;
      out(`${JSON.stringify({ schema: STATIC_CACHE_SCHEMA, dir, receipts, scopes })}\n`);
      return 0;
    }
    if (sub === 'prune') {
      const { values } = parseArgs({
        args: [...rest],
        options: { dir: { type: 'string' }, 'max-age-hours': { type: 'string', default: '48' } },
      });
      if (!values.dir) { err('usage: siso ci static-cache prune --dir DIR [--max-age-hours N]\n'); return 2; }
      const hours = Number(values['max-age-hours']);
      if (!Number.isFinite(hours) || hours < 0) { err('static-cache: --max-age-hours must be a non-negative number\n'); return 2; }
      const dropped = pruneReceipts(resolve(repo, values.dir), Date.now(), hours * 3_600_000);
      out(`${JSON.stringify({ schema: STATIC_CACHE_SCHEMA, dropped })}\n`);
      return 0;
    }
    if (sub === 'reader-digest') {
      const { values } = parseArgs({
        args: [...rest],
        options: { repo: { type: 'string', default: repo }, glob: { type: 'string', multiple: true, default: [] }, ref: { type: 'string', default: 'HEAD' } },
      });
      if (values.glob.length === 0) { err('usage: siso ci static-cache reader-digest [--repo DIR] [--ref REF] --glob PATTERN...\n'); return 2; }
      const target = resolve(values.repo);
      const listing = realStaticProbe.git(target, ['ls-tree', '-r', '-z', values.ref]);
      if (listing === null) { err(`static-cache: could not read git tree at ${values.ref}\n`); return 1; }
      const idx = treeIndex(listing);
      const digest = computeReaderDigest(idx, values.glob);
      if (digest === null) { err('static-cache: no tracked files matched --glob\n'); return 1; }
      out(`${JSON.stringify({ schema: STATIC_CACHE_SCHEMA, regular: idx.regular, globs: values.glob, digest })}\n`);
      return 0;
    }
    if (sub === 'check-key') {
      const { values } = parseArgs({
        args: [...rest],
        options: {
          repo: { type: 'string', default: repo },
          id: { type: 'string', default: 'typecheck' },
          kit: { type: 'string', default: '' },
          today: { type: 'string', default: new Date().toISOString().slice(0, 10) },
        },
      });
      const target = resolve(values.repo);
      const tree = realStaticProbe.git(target, ['rev-parse', '--verify', 'HEAD^{tree}'])?.trim() ?? '';
      const head = realStaticProbe.git(target, ['rev-parse', '--verify', 'HEAD'])?.trim() ?? '';
      const ctx: StaticCacheContext = {
        dir: join(target, '.out', 'static-cache'),
        root: target,
        tree,
        base: head,
        head,
        work: target,
        kit: values.kit === '' ? '' : resolve(values.kit),
        today: values.today,
      };
      const state = inputState(ctx, realStaticProbe, values.id, { requireKit: values.kit !== '' });
      out(`${JSON.stringify({ schema: STATIC_CACHE_SCHEMA, id: values.id, ...state })}\n`);
      return state.ok ? 0 : 1;
    }
  } catch (e) {
    err(`static-cache: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  err(`static-cache: unknown subcommand "${sub}"\n${CLI_USAGE}`);
  return 2;
}
