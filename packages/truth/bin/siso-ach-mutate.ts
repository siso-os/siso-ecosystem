#!/usr/bin/env node
// siso-ach-mutate: Meta ACH-style risk-guided mutant runner. Every mutant names the business invariant it
// attacks; a mutant only counts as KILLED when the invariant's test fails on an assertion.
//   siso-ach-mutate.ts --repo DIR --invariants INVARIANTS.json --mutants mutants.json
//                      [--only ID[,ID] | [--since COMMIT] [--shard i/n] | --merge A,B,..] [--out FILE|-] [--tree SHA] [--timeout SEC]
//                      [--kill-pattern RE] [--jobs N] [--cache-dir DIR [--cache-read-only] | --no-cache] [--json]
// INVARIANTS.json: { invariants: [{ id, module, statement, harm 1..3, door: { kind, ref } }] }  (feature-map.schema.json's sibling)
// mutants.json:    { mutants: [{ id, invariant, file, search, replace, test, tier?, timeout?, equivalent?, equivalenceTest?, targetHash? }] }
//   file is relative to --repo; search must occur exactly once in it; test runs with cwd = the copy.
// Rules:
//   - Runs in a temp copy of --repo (no .git; node_modules and the kit are links to the live ones, so a test that runs a
//     pinned dev tool sees it, and a mutant may not aim at them); the live tree is hashed before and after and must not
//     change. The copy is removed in finally, even on a crash.
//   - Baselines and mutants run --jobs at a time (default: SISO_INNER_JOBS, else the cores that are free) in a pool of at most
//     --jobs persistent hardlink clones of that copy: a mutant writes its target file (unlink first, so the hardlink
//     never reaches the copy), runs with a fresh TMPDIR, and restores the original in finally; the clone's .out is
//     dropped between runs, and a clone whose files a run added, removed or rewrote (a snapshot check) is discarded.
//     Children run with TZ=UTC and a shared NODE_COMPILE_CACHE; the slowest commands start first.
//   - Verdict cache (--cache-dir, default <repo>/.out/ach-cache; --cache-read-only reads
//     without writing; --no-cache turns it off): a KILLED or SURVIVED verdict
//     whose baseline was green is replayed when node, arch, this runner, the mutant, its target file, the UTC date and what its
//     test can read hash the same. A test that reads nothing but its imports (`readsOf`) is keyed on those and on the package.json and
//     tsconfig files above them; one that also loads an installed package, on every non-.ts file too; any other on every file in
//     the tree (fail closed), for nothing here sees what it opens. The date stays: a test may read the clock, the network or a
//     variable no key names, so no verdict outlives its day. A command whose mutants all replay runs no baseline. Verdicts
//     are written only after the run, when a re-hash shows the tree did not change under it. With --cache-read-only,
//     verdicts, baselines and killers.json are read when present (missing cacheDir = all misses) and nothing is created or
//     written inside --cache-dir (including NODE_COMPILE_CACHE).
//   - Killer hints (mutants.killers.json beside mutants.json, which --name-killers writes, and <cache-dir>/killers.json, which knows
//     better): a killed mutant's first failing test name is kept; next time a clone run
//     tries just that test first (--test-name-pattern) and counts the kill only when the same pattern is green on the
//     unmutated clone. A miss or a survivor falls back to the full command.
//   - --check-names all, or a commit: those mutants, or the ones that changed since it (their row, file, test or name), run the full command
//     beside the named test, and the full command judges. A name is never the only witness of a mutant it was not checked on.
//   - --only runs just the named mutants (the router's `kill-mutant` verify): baseline and mutant for those only.
//   - --since COMMIT runs just the mutants whose row, file or test changed since it, each by its full command, and ends green when there
//     are none. So a pull request hears that a row it adds is caught by nobody, or cannot run, and not the release that lands it.
//   - --shard i/n runs one runner's share, split by test command (a baseline runs once) and by the suite's committed costs.
//     Its file is a siso.mutants-ledger-share/1, which nothing reads as a ledger; --merge makes the ledger from every share
//     of one tree (lib/ledger-shares.ts).
//   - Comment/whitespace-only mutants are REJECTED as equivalent, as are unknown invariants, paths outside the repo,
//     and a search that is missing or ambiguous.
//   - Each test command must pass on the unmutated copy first; otherwise its mutants are ERROR, never KILLED.
//   - KILLED = non-zero exit with assertion evidence. Timeouts, signals, exit 126/127, syntax and module errors are ERROR.
//   - Harness lie guard (lib/harness.ts): a node:test baseline is green only when its summary shows every test
//     passed with nothing skipped, todo or cancelled; a missing (truncated) summary is not green.
//   - A declared-equivalent mutant needs an equivalenceTest that passes with the mutant applied and a matching targetHash.
//   - Stopped (ctrl-C, SIGTERM, or with --with-parent the end of the program with that id, which started it), it takes every
//     test it started and its copies with it. Killed outright it can do nothing, so the next run ends what it left
//     running and removes its copies.
//   - No rates, no thresholds (FABLE-2 I3): the ledger lists events. A kill by a `fake`-tier test is not in K.
// Exit 0 = every scored mutant selected is in K (killed, non-fake), 1 = at least one is not, 2 = usage error.
import { parseArgs } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import { blank, lexJs } from '../../scan/scan.api.ts';
import { inShard, mapBounded, parseJson, parseShard } from '../../contract/contract.api.ts';
import { fastClone, removeCopy, writeMutatedFile } from '../lib/fast-clone.ts';
import { buildSchemataPatch, isPlainNodeTest, schemataEnv, schemataSafety, testClosure } from '../lib/schemata-hook.ts';
import type { SchemataSafety } from '../lib/schemata-hook.ts';
import { BaselineDeduper, baselineKey, buildEnvDigest, normalizeBaselineCommand, readCachedBaseline, serializeCachedBaseline } from '../lib/baseline-dedup.ts';
import { commandCosts, jobsAtOnce, startQueue } from '../lib/queue.ts';
import { failTail, ownFolder, reapDeadRuns, reapNaming, runCmd, stopRunning, tail } from '../lib/run.ts';
import type { RunResult } from '../lib/run.ts';
import { normalizeSource } from '../lib/strip.ts';
import { harnessVerdict, pinTap } from '../lib/harness.ts';
import { failedOnAssertion, INFRA_FAILURE, killedByAssertion, killReason, ON_ASSERTION } from '../lib/kill.ts';
import type { HarnessVerdict } from '../lib/harness.ts';
import { isTier, killCounts, TEST_TIERS } from '../lib/tiers.ts';
import { sha256, staleReason } from '../lib/equivalence.ts';
import { changedSince, readNames } from '../lib/names.ts';
import { LINKED, SKIP_COPY, treeHashes } from '../lib/tree.ts';
import { mergeShares, SHARE_SCHEMA } from '../lib/ledger-shares.ts';
import type { Status } from '../lib/ledger-shares.ts';

const USAGE = 'usage: siso-ach-mutate.ts --repo DIR --invariants F --mutants F [--only ID,.. | [--since COMMIT] [--shard i/n] | --merge F,..] '
  + '[--out FILE|-] [--tree SHA] [--timeout SEC] [--kill-pattern RE] [--mode auto|clone|schemata] '
  + '[--jobs N] [--cache-dir DIR [--cache-read-only] | --no-cache] [--with-parent PID] '
  + '[--name-killers] [--check-names all|COMMIT] [--also-clean COMMAND ..] [--json]';
function usage(msg: string): never {
  console.error(`siso-ach-mutate: ${msg}\n${USAGE}`);
  process.exit(2);
}

type Invariant = { id: string; statement: string; module?: string; harm?: number };
type Mutant = {
  id: string; invariant?: unknown; file?: unknown; search?: unknown; replace?: unknown; test?: unknown; tier?: unknown;
  timeout?: unknown; equivalent?: unknown; equivalenceTest?: unknown; targetHash?: unknown;
};
type Result = { m: Mutant; status: Status; reason: string; exit?: string | number | null; durationMs?: number; tail?: string };

let opt: Record<string, string | boolean | string[] | undefined>;
try {
  opt = parseArgs({
    options: {
      repo: { type: 'string' }, invariants: { type: 'string' }, mutants: { type: 'string' }, out: { type: 'string' },
      only: { type: 'string' }, since: { type: 'string' }, shard: { type: 'string' }, merge: { type: 'string' }, tree: { type: 'string' },
      timeout: { type: 'string', default: '120' },
      'kill-pattern': { type: 'string' }, jobs: { type: 'string' }, mode: { type: 'string', default: 'auto' }, json: { type: 'boolean', default: false },
      'cache-dir': { type: 'string' }, 'cache-read-only': { type: 'boolean', default: false },
      'no-cache': { type: 'boolean', default: false }, 'with-parent': { type: 'string' },
      'name-killers': { type: 'boolean', default: false }, 'check-names': { type: 'string' }, 'also-clean': { type: 'string', multiple: true },
    },
  }).values;
} catch (e) { usage(e instanceof Error ? e.message : String(e)); }
const str = (k: string): string | undefined => (typeof opt[k] === 'string' ? opt[k] : undefined);
const need = (k: string): string => str(k) ?? usage(`--${k} required`);
const repo = resolve(need('repo'));
const invFile = resolve(need('invariants'));
const mutFile = resolve(need('mutants'));
if (!existsSync(repo) || !statSync(repo).isDirectory()) usage(`--repo ${repo} is not a directory`);
const timeoutSec = Number(str('timeout'));
const jobs = jobsAtOnce(str('jobs'), process.env, availableParallelism(), loadavg());
const cacheReadOnly = opt['cache-read-only'] === true;
if (cacheReadOnly && opt['no-cache'] === true) usage('--cache-read-only cannot be combined with --no-cache');
const cacheDir = opt['no-cache'] === true || opt['merge'] !== undefined ? null : resolve(str('cache-dir') ?? join(repo, '.out', 'ach-cache'));
if (!(timeoutSec > 0)) usage('--timeout must be a positive number of seconds');
const rawMode = str('mode') ?? 'auto';
if (rawMode !== 'auto' && rawMode !== 'clone' && rawMode !== 'schemata') usage('--mode must be auto, clone or schemata');
const mode: 'auto' | 'clone' | 'schemata' = rawMode;
let killExtra: RegExp | null = null;
const kp = str('kill-pattern');
if (kp) { try { killExtra = new RegExp(kp, 'm'); } catch (e) { usage(`bad --kill-pattern: ${String(e)}`); } }

function readList(file: string, key: string): Record<string, unknown>[] {
  let raw: unknown;
  try { raw = parseJson(readFileSync(file, 'utf8')); } catch (e) { usage(`cannot read ${file}: ${String(e)}`); }
  const list: unknown = Array.isArray(raw) ? raw : (raw as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'object' && x !== null)) usage(`${file} must be { "${key}": [ {..} ] }`);
  return list as Record<string, unknown>[];
}
const invariants: Invariant[] = readList(invFile, 'invariants').map((inv) => {
  if (typeof inv['id'] !== 'string' || !inv['id'] || typeof inv['statement'] !== 'string' || !inv['statement'].trim()) usage('every invariant needs id and statement');
  const harm = inv['harm'];
  if (harm !== undefined && !(harm === 1 || harm === 2 || harm === 3)) usage(`invariant ${inv['id']}: harm must be 1, 2 or 3`);
  return inv as Invariant;
});
const invById = new Map<string, Invariant>();
for (const inv of invariants) { if (invById.has(inv.id)) usage(`invariant ${inv.id} listed twice`); invById.set(inv.id, inv); }
const allMutants = readList(mutFile, 'mutants') as Mutant[];
const mutIds = new Set<string>();
for (const m of allMutants) {
  if (typeof m.id !== 'string' || !m.id) usage('every mutant needs an id');
  if (mutIds.has(m.id)) usage(`mutant ${m.id} listed twice`);
  mutIds.add(m.id);
}
const only = str('only')?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
for (const id of only ?? []) if (!mutIds.has(id)) usage(`--only ${id}: no such mutant in ${mutFile}`);
const shard = str('shard'), share = shard === undefined ? null : parseShard(shard), merge = str('merge')?.split(',').filter(Boolean);
if (shard !== undefined && share === null) usage(`--shard ${shard}: i/n with 1 <= i <= n <= 64`);
if ([only, share, merge].filter(Boolean).length > 1) usage('--only, --shard and --merge do not combine');
const from = str('since');
if (from !== undefined && (only ?? merge)) usage('--since does not combine with --only or --merge');
if (from !== undefined && !/^[\w./^~]/.test(from)) usage(`--since ${from}: a commit`);
/** All mutants, or those that changed since a commit. */
const asked = from === undefined ? allMutants : allMutants.filter(changedSince(repo, from, { mutants: { file: mutFile, rows: allMutants } }));
/** Commands to run with nothing planted beside those the mistakes need, for a prover that counts them (`clean` in the ledger). */
const alsoClean = Array.isArray(opt['also-clean']) ? opt['also-clean'].map(pinTap) : [];
if (alsoClean.length > 0 && only === null) usage('--also-clean needs --only: no other run says what its clean runs answered');
if (merge && str('tree') === undefined) usage('--merge needs --tree');
/** What a test command costs a runner: its clean baseline, then a kill or two that stop early. */
const commandCost = commandCosts(repo);
const myCommands = share && new Set(inShard([...new Set(asked.map((m) => String(m.test)))].toSorted(), share, commandCost));
const mutants = merge ? [] : asked.filter((m) => (only?.includes(m.id) ?? true) && (myCommands?.has(String(m.test)) ?? true));
if (from !== undefined) console.error(`siso-ach-mutate: ${asked.length} of ${allMutants.length} mutants changed since ${from}, ${mutants.length} to run here`);
if (from !== undefined && mutants.length === 0) process.exit(0);


// Classifies one finished test run. Only an assertion failure is a kill.
function classify(r: RunResult): [Status, string] {
  if (r.timedOut) return ['ERROR', `timeout after ${timeoutSec}s (a hang is not a kill)`];
  if (r.error) return ['ERROR', `could not run: ${r.error}`];
  if (r.stoppedEarly === true) return ['KILLED', ON_ASSERTION];
  if (r.signal) return ['ERROR', `killed by ${r.signal}`];
  if (r.status === 0) return ['SURVIVED', 'tests stayed green with the fault in place'];
  if (r.status === 126 || r.status === 127) return ['ERROR', `command could not run (exit ${r.status})`];
  if (killedByAssertion(r.out)) return ['KILLED', killReason(r.out)];
  const infra = r.out.match(INFRA_FAILURE);
  if (infra) return ['ERROR', `infra/syntax failure, not an assertion: ${infra[0]}`];
  if (killExtra?.test(r.out)) return ['KILLED', ON_ASSERTION];
  return ['ERROR', `exit ${r.status} without assertion evidence`];
}

type Vetted = { status: Status; reason: string } | { abs: string; original: string; mutated: string; test: string };
// Static checks that need no test run.
function vet(m: Mutant, root: string): Vetted {
  const rej = (reason: string): Vetted => ({ status: 'REJECTED', reason });
  if (typeof m.invariant !== 'string' || !invById.has(m.invariant)) return rej(`unknown invariant "${String(m.invariant)}"`);
  if (typeof m.file !== 'string' || !m.file || isAbsolute(m.file)) return rej('file must be a path relative to --repo');
  const abs = resolve(root, m.file);
  if (!abs.startsWith(root + sep)) return rej(`file ${m.file} escapes the repo`);
  if (typeof m.test !== 'string' || !m.test.trim()) return rej('test command missing');
  if (typeof m.search !== 'string' || !m.search || typeof m.replace !== 'string') return rej('search and replace must be strings; search non-empty');
  if (m.search === m.replace) return rej('search equals replace: no change');
  if (m.tier !== undefined && !isTier(m.tier)) return rej(`unknown test tier ${JSON.stringify(m.tier)} (one of ${TEST_TIERS.join(', ')})`);
  if (!existsSync(abs)) return rej(`file ${m.file} not found`);
  // A copy holds a link here, so a write would land in the live folder every other copy reads too.
  const top = relative(realpathSync(root), realpathSync(abs)).split(sep)[0];
  if (top === '..' || LINKED.some((l) => l === top)) return rej(`file ${m.file} is not this repo's own`);
  const original = readFileSync(abs, 'utf8');
  const count = original.split(m.search).length - 1;
  if (count === 0) return rej('search text not found in file');
  if (count > 1) return rej(`search text occurs ${count} times; make it unique`);
  const replace = m.replace;
  const mutated = original.replace(m.search, () => replace);
  if (normalizeSource(original, m.file) === normalizeSource(mutated, m.file)) return rej('equivalent: changes only comments or whitespace');
  if (m.equivalent === true) {
    const stale = staleReason(m, original);
    if (stale) return { status: 'STALE', reason: stale };
  }
  return { abs, original, mutated, test: pinTap(m.test) }; // TAP: Node 23+ prints spec, whose kills carry no `not ok` line
}

// Hashes every file a mutant names, to prove the live tree was never written; the same hashes key the ledger's inputs.
const liveFiles = [...new Set(allMutants.map((m) => m.file).filter((f): f is string => typeof f === 'string' && f !== '' && !isAbsolute(f)))]
  .map((f) => resolve(repo, f)).filter((f) => f.startsWith(repo + sep) && existsSync(f)).toSorted();
const liveBefore = new Map(liveFiles.map((f) => [f, sha256(readFileSync(f))]));
const inputsSha = sha256([sha256(readFileSync(invFile)), sha256(readFileSync(mutFile)), ...liveBefore.values()].join('\n'));

// --- verdict cache and killer hints (content-keyed, fail closed)
type Cached = { status: 'KILLED' | 'SURVIVED'; reason: string };
const RUNNER_FILES = ['../bin/siso-ach-mutate.ts', '../bin/tap-ended.ts', '../lib/run.ts', '../lib/kill.ts', '../lib/harness.ts', '../lib/schemata-hook.ts',
  '../lib/baseline-dedup.ts', '../lib/fast-clone.ts', '../lib/strip.ts', '../lib/tiers.ts', '../lib/equivalence.ts', '../lib/tree.ts'];
/** The repo's own list. The cache keeps one too, which knows better. */
const KILLERS = mutFile.replace(/(?:\.json)?$/, '.killers.json');
/** Mutants the list names no test for, or another than killed them now. The right test that catches its mutant only after the tests before it
 *  is not here: no new name would mend that, and the whole command judges it each time. */
const renamed: { id: string; by: string }[] = [];
const killers = { ...readNames(KILLERS), ...(cacheDir === null ? {} : readNames(join(cacheDir, 'killers.json'))) };
const since = str('check-names') ?? from;
/** Whether the full command judges this mutant although a test is named for it. */
const checkName = since === undefined ? () => false : since === 'all' ? () => true
  : changedSince(repo, since, { mutants: { file: mutFile, rows: allMutants }, names: { file: KILLERS, of: killers } });
const runnerSha = sha256(RUNNER_FILES.map((f) => sha256(readFileSync(fileURLToPath(new URL(f, import.meta.url))))).join('\n'));
const day = new Date().toISOString().slice(0, 10);
const ENV_SKIP = new Set(['NODE_TEST_CONTEXT', 'SISO_INNER_JOBS', 'SISO_ACH_MUTANT_ID', 'SISO_SCAR_VERDICTS']);
const envKey = Object.entries(process.env)
  .filter(([k]) => /^(?:SISO_|NODE_)/.test(k) && !ENV_SKIP.has(k))
  .map(String).toSorted();
const envDigest = buildEnvDigest({
  nodeVersion: process.version, arch: process.arch, platform: process.platform, runnerSha, envKey, mode, killPattern: kp ?? null,
});

/** Builtins that open no file by its path and run no text as code. One that is not named here keeps the whole tree in the key. */
const PATHLESS = new Set(['assert', 'assert/strict', 'async_hooks', 'buffer', 'console', 'constants', 'crypto', 'diagnostics_channel', 'dns', 'dns/promises',
  'events', 'http', 'http2', 'https', 'net', 'os', 'path', 'path/posix', 'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline',
  'stream', 'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'test', 'test/reporters', 'timers', 'timers/promises', 'tls', 'tty',
  'url', 'util', 'util/types', 'zlib']);
/** Ways past the import list to a file or to code: `testClosure` calls a file with one of these pure. */
const HIDDEN_READ = /\b(?:require|eval|_linkedBinding)\b|\bFunction\s*\(|\bprocess\s*(?:\?\.\s*)?\[|\.\s*binding\b|\bmeta\s*\.\s*resolve\b|[sS]napshot|\\/;
const HIDDEN_NAME = /getBuiltinModule|loadEnvFile|createRequire|dlopen/;
/** `run` of node:test starts other test files. */
const TEST_RUN = /\.\s*run\b|\brun\b[^{}]*\}\s*from\b/;
/** Flags of `node --test` that name no file. */
const PLAIN_FLAG = /^--test(?:-only|-force-exit|-(?:name-pattern|skip-pattern|timeout|concurrency|isolation)=.*)?$/;
const PLAIN_REPORT = /^--test-reporter(?:=(?:tap|spec|dot|junit)|-destination=std(?:out|err))$/;
const PLAIN_NODE_OPTION = /^(?:--no-warnings|--max-old-space-size=\d+|--stack-trace-limit=\d+)?$/;
const TYPES_ONLY = /\b(?:import|export)\s+type\s*(?:\{[^{}]*\}|\*(?:\s*as\s+[\w$]+)?|(?!from\b)[\w$]+)\s*from\s*(['"]) *\1/g;
/** What loading and running a file reads: files its imports name, installed packages too, or nobody can say. */
type Reads = 'imports' | 'packages' | 'anything';
const worst = (all: readonly Reads[]): Reads => (all.includes('anything') ? 'anything' : all.includes('packages') ? 'packages' : 'imports');
/** An installed package, not a link back into the repo (a workspace), whose files would be nobody's. */
function installed(spec: string): boolean {
  const name = /^(?:@[\w.-]+\/)?\w[\w.-]*(?=\/|$)/.exec(spec)?.[0], home = join(repo, 'node_modules');
  return name !== undefined && existsSync(join(home, name)) && realpathSync(join(home, name)).startsWith(realpathSync(home) + sep);
}
/** `testClosure` reads line by line and passes over what it does not know. This reads through the lexer and refuses that instead: every
 *  import must be a file of `loaded`, a pathless builtin or an installed package. */
function readsOf(file: string, src: string, loaded: ReadonlySet<string>): Reads {
  if (file.endsWith('.json')) return 'imports';
  if (!/\.[cm]?[jt]s$/.test(file)) return 'anything';
  const code = lexJs(src.replace(/^#!.*/, blank)).code.replace(TYPES_ONLY, blank);
  if (HIDDEN_READ.test(code) || HIDDEN_NAME.test(src) || TEST_RUN.test(code) || /\bimport\s*\((?!\s*(['"]) *\1\s*[,)])/.test(code)) return 'anything';
  return worst([...code.matchAll(/\b(?:from|import(?:\s*\()?)\s*(['"]) *\1/g)].map((m): Reads => {
    const end = m.index + m[0].length - 1, spec = src.slice(code.lastIndexOf(m[1] ?? '', end - 1) + 1, end);
    if (isBuiltin(spec)) return PATHLESS.has(spec.replace(/^node:/, '')) ? 'imports' : 'anything';
    if (/^\.\.?\//.test(spec)) return loaded.has(join(dirname(file), spec).split(sep).join('/')) ? 'imports' : 'anything';
    return installed(spec) ? 'packages' : 'anything';
  }));
}
type Runnable = { abs: string; mutated: string; test: string };
type CacheCtx = { keyOf: (m: Mutant, v: Runnable) => string; allSha: () => string };
/** Hashes on demand: the whole tree is read only for a test that may read all of it, or for a run. */
function cacheSetup(): CacheCtx {
  let tree: [string, string][] | undefined, whole: string | undefined, nonTs: string | undefined;
  const files = (): [string, string][] => (tree ??= treeHashes(repo));
  const allSha = (): string => (whole ??= sha256(JSON.stringify(files())));
  const nonTsSha = (): string => (nonTs ??= sha256(JSON.stringify(files().filter(([f]) => !/\.[cm]?tsx?$/.test(f)))));
  const hashed = (f: string): [string, string] => [f, sha256(readFileSync(join(repo, f)))];
  /** What Node reads to load `loaded` besides them: the package.json above each. It reads no tsconfig; a loader may. */
  const configs = (loaded: readonly string[]): string[] => {
    const dirs = new Set<string>(['.']);
    for (const f of loaded) for (let d = dirname(f); !dirs.has(d); d = dirname(d)) dirs.add(d);
    return [...dirs].flatMap((d) => readdirSync(join(repo, d)).filter((n) => /^(?:package|[jt]sconfig.*)\.json$/.test(n)).map((n) => join(d, n))).toSorted();
  };
  const plainOptions = (process.env['NODE_OPTIONS'] ?? '').split(/\s+/).every((o) => PLAIN_NODE_OPTION.test(o));
  const known = new Map<string, { loaded: ReadonlySet<string>; reads: Reads; sha: string }>();
  const lookAt = (cmd: string): { loaded: ReadonlySet<string>; reads: Reads; sha: string } => {
    const c = testClosure(repo, cmd, { full: true }), loaded = new Set(c?.files);
    const unknown = { loaded, reads: 'anything', sha: '' } as const;
    const plainFlags = cmd.trim().split(/\s+/).slice(1).every((w) => !w.startsWith('-') || PLAIN_FLAG.test(w) || PLAIN_REPORT.test(w));
    if (c?.kind !== 'pure' || !plainOptions || !plainFlags) return unknown;
    const root = realpathSync(repo);
    // Node follows a link and resolves imports from where it leads.
    if (c.files.some((f) => realpathSync(join(repo, f)) !== join(root, f))) return unknown;
    const reads = worst(c.files.map((f) => readsOf(f, readFileSync(join(repo, f), 'utf8'), loaded)));
    return reads === 'anything' ? unknown : { loaded, reads, sha: sha256(JSON.stringify([...c.files, ...configs(c.files)].map(hashed))) };
  };
  const reachOf = (m: Mutant, v: Runnable): string => {
    let k = known.get(v.test);
    if (k === undefined) { k = lookAt(v.test); known.set(v.test, k); }
    // The mistake may itself import or read what the file as it stands does not.
    const reads = k.reads === 'anything' ? k.reads : worst([k.reads, readsOf(String(m.file), v.mutated, k.loaded)]);
    return reads === 'anything' ? allSha() : reads === 'packages' ? sha256(JSON.stringify([nonTsSha(), k.sha])) : k.sha;
  };
  const keyOf = (m: Mutant, v: Runnable): string => sha256(JSON.stringify([
    'ach-verdict-v1', process.version, process.arch, runnerSha, envKey, mode, kp ?? null, day,
    [m.id, m.file, m.search, m.replace, m.test], sha256(readFileSync(v.abs)), reachOf(m, v),
  ]));
  return { keyOf, allSha };
}
/** Write `body` to `file` through a rename, so a reader never sees half a verdict. */
function atomicWrite(file: string, body: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, file);
}
const readCached = (file: string): Cached | null => {
  try {
    const raw: unknown = parseJson(readFileSync(file, 'utf8'));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const row = new Map(Object.entries(raw as Record<string, unknown>)), status = row.get('status'), reason = row.get('reason');
    if (typeof reason !== 'string') return null;
    return status === 'KILLED' ? { status: 'KILLED', reason } : status === 'SURVIVED' ? { status: 'SURVIVED', reason } : null;
  } catch { return null; } // a missing or torn entry is a miss
};
/** The first failing subtest a TAP run names (the innermost, printed first), or null. File-level entries are skipped. */
function killerOf(out: string): string | null {
  for (const m of out.matchAll(/^\s*not ok \d+ - (.+?)\s*(?:#.*)?$/gm)) {
    const name = m[1]?.trim() ?? '';
    if (name !== '' && !/[\\/].*\.[cm]?[jt]sx?$/.test(name)) return name;
  }
  return null;
}
/** `cmd` narrowed to tests named like `killer`: every character but [A-Za-z0-9_-] becomes `.`, so the pattern needs no
 *  shell quoting and matches at least the killer. null when `cmd` is not plain `node --test` or already names a pattern. */
function withKiller(cmd: string, killer: string): string | null {
  if (!isPlainNodeTest(cmd) || /--test-name-pattern/.test(cmd)) return null;
  const pattern = killer.replace(/[^A-Za-z0-9_-]/g, '.').slice(0, 200);
  return pattern.replace(/\./g, '') === '' ? null : cmd.replace(/^(\s*node(?:\s+--test)?)(?=\s)/, `$1 --test-name-pattern=${pattern}`);
}

const results: Result[] = [];
if (merge) {
  const whole = mergeShares(merge, { tree: need('tree'), inputs: inputsSha, mutants: allMutants });
  if (!whole.ok) usage(`--merge: ${whole.error}`);
  results.push(...whole.value);
}
const pending: [string, string][] = []; // cache writes, made only after the live tree is re-checked
let cacheAllSha: string | null = null;
/** Whether the tree, and each key a run answered for, are after the run what they were before it. */
let unchanged = (): boolean => false;
/** Every test command's run with nothing planted, for a prover that counts it instead of running it again. */
const cleanRuns: { test: string; exit: number | null; harnessOk: boolean; tests: number | null; durationMs: number; tail?: string }[] = [];
// The real path: it is what node tells a test of itself, and so what the command line of whatever a test starts names.
const runsRoot = realpathSync(tmpdir());
reapDeadRuns(runsRoot, removeCopy); // runs killed outright before this one
const work = ownFolder(runsRoot);
let inFolder = true;
/** The folder goes last: from then on its name may be another run's. */
const leave = (): void => { if (inFolder) { reapNaming(work); inFolder = false; removeCopy(work); } };
/** Stopped from outside: the tests it started, what they started and the copies all go with it. */
const stop = (code: number): never => { stopRunning(); leave(); process.exit(code); };
process.once('SIGINT', () => stop(130));
process.once('SIGTERM', () => stop(143));
const parent = str('with-parent');
/** Asked at once too: a starter that ended while this was loading is never seen to leave. */
const orphaned = (): void => { if (parent !== undefined && String(process.ppid) !== parent) stop(143); };
orphaned();
if (parent !== undefined) setInterval(orphaned, 500).unref();
const copy = join(work, 'repo');
try {
  // One V8 compile cache for every child (content-keyed by V8): persistent beside the verdicts, else for this run only;
  // never in the caller's TMPDIR.
  const compileCache = resolve(process.env['NODE_COMPILE_CACHE'] || join(cacheReadOnly ? work : (cacheDir ?? work), 'node-compile-cache'));
  try { mkdirSync(compileCache, { recursive: true }); } catch (e) { console.error(`siso-ach-mutate: no compiled code is kept: ${String(e)}`); }
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC', NODE_COMPILE_CACHE: compileCache };
  const timeoutMs = (m: Mutant): number => Math.max(1, Number(m.timeout) || timeoutSec) * 1000;
  let copyReady: Promise<string> | null = null;
  const ensureCopy = (): Promise<string> => {
    if (!copyReady) copyReady = fastClone(repo, copy, { skip: SKIP_COPY }).then(() => copy);
    return copyReady;
  };
  /** A folder is named by what runs in it, not by its turn: the same run finds itself at the same path again. */
  const nameOf = (s: string): string => sha256(s).slice(0, 16);
  let clones = 0;
  const idle: string[] = [];
  /** Each pooled clone's entries (path -> inode, size, mtime; 'd' for a directory), taken when it was made. */
  const snaps = new Map<string, Map<string, string>>();
  const sig = (abs: string): string => {
    const st = lstatSync(abs);
    return st.isDirectory() ? 'd' : `${st.ino}:${st.size}:${st.mtimeMs}`;
  };
  const snapshot = (root: string, rel = '', out = new Map<string, string>()): Map<string, string> => {
    for (const name of readdirSync(rel === '' ? root : join(root, rel))) {
      if (rel === '' && (name === '.out' || LINKED.some((l) => l === name))) continue;
      const r = rel === '' ? name : `${rel}/${name}`, s = sig(join(root, r));
      out.set(r, s);
      if (s === 'd') snapshot(root, r, out);
    }
    return out;
  };
  /** The clone holds exactly what it held when it was made: no file added, removed, replaced or written. */
  const pristine = (dir: string): boolean => {
    const want = snaps.get(dir);
    if (want === undefined) return false;
    const got = snapshot(dir);
    return got.size === want.size && [...want].every(([k, s]) => got.get(k) === s);
  };
  /** Node keeps a file's compiled code by its path, so every clone would compile the same files again. Portable paths are counted from the cache
   *  folder: each clone has a link to the one cache at the same place beside it, and all of them share its entries. Node checks an entry
   *  against the text of the file it loads, so a mutated file never runs another's code. */
  const cacheLinkOf = (dir: string): string => join(dirname(dir), 'v8');
  const cloneEnv = (dir: string, own: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
    ({ ...own, NODE_COMPILE_CACHE: cacheLinkOf(dir), NODE_COMPILE_CACHE_PORTABLE: '1' });
  /** A pooled hardlink clone of the pristine copy (node_modules a link to the live one). At most --jobs exist
   *  at once, since at most --jobs tasks hold one. A clone goes back to the pool only when a snapshot shows the run left it
   *  as it was (a fail-fast kill skips a test's cleanup); otherwise it is removed and the next task makes a fresh one. */
  const inClone = async <T>(task: (dir: string) => Promise<T>): Promise<T> => {
    let dir = idle.pop();
    if (dir === undefined) {
      const base = await ensureCopy();
      dir = join(work, `c${++clones}`, 'repo');
      mkdirSync(dirname(dir));
      symlinkSync(compileCache, cacheLinkOf(dir), 'dir');
      await fastClone(base, dir, { hardlink: true });
      for (const name of LINKED) if (existsSync(join(repo, name))) symlinkSync(join(repo, name), join(dir, name), 'dir');
      snaps.set(dir, snapshot(dir));
    }
    const held = dir;
    try { return await task(held); } finally {
      removeCopy(join(held, '.out')); // generated output never carries into the next run
      if (pristine(held)) idle.push(held);
      else { snaps.delete(held); removeCopy(dirname(held)); }
    }
  };
  /** Runs `task` with `rel` mutated in a pooled clone; the original is restored (and re-recorded) before reuse. */
  const inMutatedClone = <T>(rel: string, v: { mutated: string; original: string }, task: (dir: string) => Promise<T>): Promise<T> =>
    inClone(async (dir) => {
      const target = join(dir, rel);
      writeMutatedFile(target, v.mutated);
      try { return await task(dir); } finally {
        writeMutatedFile(target, v.original);
        snaps.get(dir)?.set(rel.split(sep).join('/'), sig(target)); // the restored file is a new inode with the original text
      }
    });
  if (cacheDir !== null && !cacheReadOnly) mkdirSync(cacheDir, { recursive: true });
  const cache = cacheDir === null ? null : cacheSetup();
  const vetted = mutants.map((m) => ({ m, v: vet(m, repo) }));
  const keys = vetted.map(({ m, v }) => (cache === null || 'status' in v || m.equivalent === true ? null : join(cacheDir ?? '', cache.keyOf(m, v))));
  const hits = keys.map((k, i) => (k === null || checkName(mutants[i] ?? { id: '' }) ? null : readCached(k)));
  const schemataKinds: readonly (SchemataSafety | null)[] = vetted.map(({ m, v }) => {
    if ('status' in v || m.equivalent === true || mode === 'clone') return null;
    const rel = relative(repo, v.abs).split(sep).join('/');
    if (mode === 'schemata') return /\.[cm]?[jt]s$/.test(rel) && isPlainNodeTest(v.test) ? 'pure' : null;
    const safety = schemataSafety(repo, rel, v.test);
    return safety === 'pure' || safety === 'read-only-fs' ? safety : null;
  });
  const schemataMask = schemataKinds.map((k) => k !== null);
  const alsoCleanCanon = new Set(alsoClean.map(normalizeBaselineCommand));
  type BaseOutcome =
    | { readonly green: true; readonly tests: number | null; readonly replayed: true }
    | { readonly green: boolean; readonly tests: number | null; readonly harness: HarnessVerdict; readonly r: RunResult; readonly replayed: false };
  const baselineByCanon = new Map<string, BaseOutcome>();
  const baselinePairs: [string, string][] = [];
  const patternDeduper = new BaselineDeduper<boolean>();
  // A command needs its baseline only while one of its scored mutants has no replayable verdict, or when it was asked for.
  const allCommands = [...new Set([...vetted.flatMap(({ m, v }, i) => ('status' in v || m.equivalent === true || hits[i] ? [] : [v.test])), ...alsoClean])];
  // Before the first run. When every verdict replays nothing runs, so nobody asks for the tree.
  const batchTreeDigest = cache !== null && allCommands.length > 0 ? cache.allSha() : inputsSha;
  const commands: string[] = [];
  const scheduledCanon = new Set<string>();
  for (const cmd of allCommands) {
    const canon = normalizeBaselineCommand(cmd);
    baselinePairs.push([cmd, canon]);
    if (scheduledCanon.has(canon)) continue;
    scheduledCanon.add(canon);
    const bKey = baselineKey('baseline', canon, batchTreeDigest, envDigest, day);
    // Replaying a cached clean baseline is strictly bounded to identical (command, treeDigest, envDigest, day);
    // --also-clean always executes fresh and cached baselines are never claimed in ledger.clean.runs.
    const cached = cache !== null && cacheDir !== null && !alsoCleanCanon.has(canon) ? readCachedBaseline(join(cacheDir, `b-${bKey}`)) : null;
    if (cached !== null) {
      baselineByCanon.set(canon, { green: true, tests: cached.tests, replayed: true });
      continue;
    }
    commands.push(cmd);
  }
  const baseOf = (cmd: string): BaseOutcome | undefined => baselineByCanon.get(normalizeBaselineCommand(cmd));
  const pureCmd = (cmd: string): boolean => vetted.some(({ v }, i) => !('status' in v) && v.test === cmd && schemataMask[i] === true)
    && vetted.every(({ v }, i) => 'status' in v || v.test !== cmd || schemataMask[i] === true);
  const firstOf = (cmd: string): Mutant | undefined => vetted.find(({ v }) => !('status' in v) && v.test === cmd)?.m;
  const queue = startQueue({ baselines: commands.map((cmd) => ({ cmd, pure: pureCmd(cmd) })), pure: schemataMask, cost: commandCost,
    mutants: vetted.map(({ v }, i) => ('status' in v || hits[i] ? null : v.test)) });
  const ran = new Map<number, Result>();
  const killedBy = new Map<number, string | null>();
  const unnamed = new Set<number>(); // judged by the whole command, on disk
  /** Whether a hint-narrowed command is green on an unmutated copy (deduped by command, tree, env). */
  const patternGreen = (cmd: string, fullCmd: string, ms: number, inRepo = false): Promise<boolean> => {
    // If the full command baseline already passed with exactly 1 test, the narrowed pattern runs that exact test.
    const fullBase = baseOf(fullCmd);
    if (fullBase?.green === true && fullBase.tests === 1) return Promise.resolve(true);
    const pKey = baselineKey('pattern-green', cmd, batchTreeDigest, envDigest, day);
    if (cache !== null && cacheDir !== null && readCachedBaseline(join(cacheDir, `b-${pKey}`)) !== null) return Promise.resolve(true);
    return patternDeduper.run(pKey, async () => {
      const gtmp = join(work, `g-${nameOf(cmd)}`);
      mkdirSync(gtmp, { recursive: true });
      const genv = { ...env, TMPDIR: gtmp };
      const r = inRepo
        ? await runCmd(cmd, { cwd: repo, env: genv, timeoutMs: ms })
        : await inClone((dir) => runCmd(cmd, { cwd: dir, env: cloneEnv(dir, genv), timeoutMs: ms }));
      const h = harnessVerdict(cmd, r.out);
      const ok = r.status === 0 && !r.timedOut && !r.error && h.ok;
      if (ok && cache !== null && cacheDir !== null) {
        pending.push([join(cacheDir, `b-${pKey}`), serializeCachedBaseline({ tests: h.counts?.tests ?? null, durationMs: r.durationMs })]);
      }
      return ok;
    });
  };
  await mapBounded(queue, jobs, async (job) => {
    if (job.kind === 'baseline') {
      const m = firstOf(job.cmd);
      const ms = m ? timeoutMs(m) : 300_000; // as long as the prover gives it
      const canon = normalizeBaselineCommand(job.cmd);
      const bKey = baselineKey('baseline', canon, batchTreeDigest, envDigest, day);
      // Baselines get a private TMPDIR under work too, so a child cache (e.g. gates v2-cache) never leaks into the caller TMPDIR.
      const btmp = join(work, `b-${nameOf(job.cmd)}`);
      mkdirSync(btmp);
      const benv = { ...env, TMPDIR: btmp };
      const r = pureCmd(job.cmd)
        ? await runCmd(job.cmd, { cwd: repo, env: benv, timeoutMs: ms })
        : await inClone((dir) => runCmd(job.cmd, { cwd: dir, env: cloneEnv(dir, benv), timeoutMs: ms }));
      const harness = harnessVerdict(job.cmd, r.out);
      const green = r.status === 0 && !r.timedOut && !r.error && harness.ok;
      if (green && cache !== null && cacheDir !== null) {
        pending.push([join(cacheDir, `b-${bKey}`), serializeCachedBaseline({ tests: harness.counts?.tests ?? null, durationMs: r.durationMs })]);
      }
      baselineByCanon.set(canon, { green, tests: harness.counts?.tests ?? null, harness, r, replayed: false });
      return;
    }
    const { m, v } = vetted[job.i] ?? { m: undefined, v: undefined };
    if (!m || !v) return;
    if ('status' in v) { ran.set(job.i, { m, status: v.status, reason: v.reason }); return; }
    const hit = hits[job.i];
    if (hit) { ran.set(job.i, { m, status: hit.status, reason: hit.reason, durationMs: 0 }); return; }
    // Fail fast: if this command's baseline already finished red, skip mutant work immediately.
    const knownBase = m.equivalent === true ? undefined : baseOf(v.test);
    if (knownBase !== undefined && !knownBase.green) {
      ran.set(job.i, { m, status: 'ERROR', reason: 'baseline not green on the unmutated copy', durationMs: 0 });
      return;
    }
    const rel = relative(repo, v.abs);
    const mtmp = join(work, `t-${nameOf(m.id)}`);
    mkdirSync(mtmp, { recursive: true });
    const mutEnv = { ...env, SISO_ACH_MUTANT_ID: m.id, TMPDIR: mtmp };
    const runClone = (cmd: string, fastKill: boolean): Promise<RunResult> => inMutatedClone(rel, v, (dir) => runCmd(cmd, {
      cwd: dir, env: cloneEnv(dir, mutEnv), timeoutMs: timeoutMs(m),
      ...(fastKill ? { stopWhen: failedOnAssertion } : {}),
    }));
    /** The killer hint: a kill by the remembered test alone, counted only when that test is green unmutated. */
    const hinted = async (): Promise<RunResult | null> => {
      const killer = killers[m.id];
      const cmd = killer === undefined ? null : withKiller(v.test, killer);
      if (cmd === null) return null;
      const r = await runClone(cmd, true);
      if (classify(r)[0] !== 'KILLED') return null;
      return (await patternGreen(cmd, v.test, timeoutMs(m))) ? r : null;
    };
    if (m.equivalent === true) {
      const eqCmd = String(m.equivalenceTest);
      const e = await runClone(eqCmd, false);
      const h = harnessVerdict(eqCmd, e.out);
      const proven = e.status === 0 && !e.timedOut && !e.error && h.ok;
      ran.set(job.i, { m, status: proven ? 'EQUIVALENT' : 'STALE', reason: proven ? 'equivalenceTest passed with the mutant applied' : `equivalenceTest did not prove equivalence (${e.status === 0 ? h.reason : `exit ${e.timedOut ? 'timeout' : String(e.status)}`})`, tail: proven ? '' : tail(e.out) });
      return;
    }
    let r: RunResult;
    const safety = schemataKinds[job.i] ?? null;
    if (safety !== null) {
      const patchFile = join(work, `p${job.i}.json`);
      const hitFile = join(work, `h${job.i}.hit`);
      writeFileSync(patchFile, JSON.stringify(buildSchemataPatch(v.abs, v.mutated, hitFile)));
      const childEnv = schemataEnv(mutEnv, patchFile);
      const runInRam = (cmd: string): Promise<RunResult> =>
        runCmd(cmd, { cwd: repo, env: childEnv, timeoutMs: timeoutMs(m), stopWhen: failedOnAssertion });
      const hintedInRam = async (): Promise<RunResult | null> => {
        const killer = killers[m.id];
        const cmd = killer === undefined ? null : withKiller(v.test, killer);
        if (cmd === null) return null;
        const hr = await runInRam(cmd);
        if (classify(hr)[0] !== 'KILLED' || !existsSync(hitFile)) return null;
        return (await patternGreen(cmd, v.test, timeoutMs(m), true)) ? hr : null;
      };
      const quick = await hintedInRam();
      if (quick === null && killers[m.id] !== undefined) unnamed.add(job.i);
      r = quick === null || checkName(m) ? await runInRam(v.test) : quick;
      // Fail closed: if the mutated module was never intercepted in RAM, or a read-only-fs mutant survived in RAM,
      // confirm the verdict on disk in an isolated clone.
      const missedHook = !existsSync(hitFile);
      if (mode === 'auto' && (missedHook || (safety === 'read-only-fs' && r.status === 0))) r = await runClone(v.test, true);
    } else {
      const quick = await hinted();
      if (quick === null) unnamed.add(job.i);
      r = quick === null || checkName(m) ? await runClone(v.test, true) : quick;
    }
    const [status, reason] = classify(r);
    if (status === 'KILLED') killedBy.set(job.i, killerOf(r.out));
    ran.set(job.i, {
      m, status, reason,
      exit: r.timedOut ? 'timeout' : r.status ?? r.signal ?? r.error,
      durationMs: r.durationMs,
      tail: status === 'KILLED' ? '' : tail(r.out),
    });
  });
  // A mutant's verdict counts only when its test command was green on the unmutated copy; only such a verdict is cached.
  for (const [i, { m, v }] of vetted.entries()) {
    const got = ran.get(i);
    if (!got) continue;
    const base = 'status' in v || m.equivalent === true || hits[i] ? undefined : baseOf(v.test);
    if (base && !base.replayed && !base.green) {
      const why = base.r.status === 0 && !base.harness.ok
        ? base.harness.reason
        : `exit ${base.r.timedOut ? 'timeout' : String(base.r.status ?? base.r.signal ?? base.r.error)}`;
      results.push({ m, status: 'ERROR', reason: `baseline not green on the unmutated copy (${why})`, tail: failTail(base.r.out) });
      continue;
    }
    results.push(got);
    const key = keys[i];
    if (base && key && (got.status === 'KILLED' || got.status === 'SURVIVED')) {
      pending.push([key, `${JSON.stringify({ status: got.status, reason: got.reason })}\n`]);
    }
    const killer = killedBy.get(i);
    if (killer && unnamed.has(i) && base?.green === true && killers[m.id] !== killer) renamed.push({ id: m.id, by: killer });
    if (killer) killers[m.id] = killer;
  }
  if (cache && cacheDir !== null && killedBy.size > 0) pending.push([join(cacheDir, 'killers.json'), `${JSON.stringify(killers, null, 2)}\n`]);
  if (cache !== null && allCommands.length > 0) {
    cacheAllSha = batchTreeDigest;
    unchanged = () => {
      const now = cacheSetup();
      return now.allSha() === batchTreeDigest
        && vetted.every(({ m, v }, i) => 'status' in v || !keys[i] || hits[i] || keys[i] === join(cacheDir ?? '', now.keyOf(m, v)));
    };
  }
  for (const [cmd, canon] of baselinePairs) {
    const b = baselineByCanon.get(canon);
    if (b === undefined || b.replayed === true) continue; // a cached baseline did not execute here, so never claim it as a fresh clean run
    cleanRuns.push({ test: cmd, exit: b.r.status, harnessOk: b.green, tests: b.harness.counts?.tests ?? null,
      durationMs: Math.round(b.r.durationMs), ...(b.green ? {} : { tail: failTail(b.r.out) }) });
  }
} finally {
  leave();
}

for (const [f, h] of liveBefore) {
  if (!existsSync(f) || sha256(readFileSync(f)) !== h) {
    console.error(`siso-ach-mutate: LIVE TREE CHANGED during the run: ${relative(repo, f)}. Refusing to write a ledger.`);
    process.exit(1);
  }
}
// Verdicts are cached only when the tree they were keyed on is still the tree after the run (no edit raced the copy).
const sameTree = unchanged();
if (!cacheReadOnly && sameTree) for (const [file, body] of pending) atomicWrite(file, body);
if (opt['name-killers'] === true) {
  const named = Object.entries(killers).filter(([id]) => mutIds.has(id)).toSorted(([a], [b]) => (a < b ? -1 : 1));
  atomicWrite(KILLERS, `[\n${named.map(([id, by]) => `  ${JSON.stringify({ id, by })}`).join(',\n')}\n]\n`);
}

const SCORED: ReadonlySet<Status> = new Set<Status>(['KILLED', 'SURVIVED', 'ERROR', 'STALE']);
const rows = results.map((r) => {
  const tier = typeof r.m.tier === 'string' ? r.m.tier : null;
  const inv = typeof r.m.invariant === 'string' ? invById.get(r.m.invariant) : undefined;
  const row = {
    id: r.m.id, invariant: inv?.id ?? null, module: inv?.module ?? null, file: r.m.file ?? null, test: r.m.test ?? null, tier,
    status: r.status, killedBy: r.status === 'KILLED' ? { test: r.m.test, tier } : null, reason: r.reason,
    exit: r.exit ?? null, durationMs: r.durationMs ?? null,
  };
  const equivalence = r.m.equivalent === true ? { equivalent: true, equivalenceTest: r.m.equivalenceTest ?? null, targetHash: r.m.targetHash ?? null } : {};
  return Object.assign(row, equivalence, r.tail ? { tail: r.tail } : {});
});
const ids = (pred: (row: (typeof rows)[number]) => boolean): string[] => rows.filter(pred).map((r) => r.id);
const K = ids(killCounts);
const invRows = invariants.map((inv) => {
  const mine = rows.filter((r) => r.invariant === inv.id);
  return { id: inv.id, module: inv.module ?? null, harm: inv.harm ?? 1, scored: mine.filter((r) => SCORED.has(r.status)).length, killed: mine.filter(killCounts).map((r) => r.id) };
});
const ledger = {
  schema: shard === undefined ? 'siso.mutants-ledger/2' : SHARE_SCHEMA,
  ...(shard === undefined ? {} : { shard }),
  tree: str('tree') ?? null,
  inputs: { sha256: inputsSha, files: liveBefore.size },
  // For the prover, which asks with --only: what the clean runs ran on. No tree: it changed meanwhile, or nothing hashed it (--no-cache), so
  // they speak for no tree.
  ...(only === null ? {} : { clean: { tree: sameTree ? cacheAllSha : null, node: process.version, runs: cleanRuns }, renamed }),
  only,
  K,
  survived: ids((r) => r.status === 'SURVIVED'),
  error: ids((r) => r.status === 'ERROR'),
  stale: ids((r) => r.status === 'STALE'),
  fakeKilled: ids((r) => r.status === 'KILLED' && !killCounts(r)),
  equivalent: ids((r) => r.status === 'EQUIVALENT'),
  rejected: ids((r) => r.status === 'REJECTED'),
  invariants: invRows,
  uncovered: invRows.filter((r) => r.scored === 0).map((r) => r.id),
  mutants: rows,
};
const scored = rows.filter((r) => SCORED.has(r.status));
const ok = scored.length > 0 && scored.every(killCounts);

const out = str('out') ?? 'mutants-ledger.json';
if (out !== '-') {
  const outPath = resolve(out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(ledger, null, 2)}\n`);
}
if (opt['json'] === true) console.log(JSON.stringify(ledger, null, 2));
else {
  for (const r of rows) console.log(`${r.status.padEnd(10)} ${r.id} [${String(r.invariant)}] ${r.reason}${r.tail ? `\n${r.tail.replace(/^/gm, '           ')}` : ''}`);
  console.log(`K=${K.length} of ${scored.length} scored (${ledger.rejected.length} rejected, ${ledger.fakeKilled.length} fake-tier kills not counted); uncovered invariants: ${ledger.uncovered.join(', ') || 'none'}`);
  console.log(ok ? 'ACH: ALL KILLED' : 'ACH: NOT ALL KILLED');
}
process.exitCode = ok ? 0 : 1;
