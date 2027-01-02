#!/usr/bin/env node
// siso-check: every static wall in one parallel run, skipped when nothing it reads has changed.
//   siso-check.ts [--json] [--compact] [--runs N] [--out FILE] [--tree SHA] [--no-cache] [--only a,b] [--repo DIR] [--config-path FILE] [--require-scars]
//   siso-check.ts --fast <file>...        typecheck + oxlint + ast-grep on the files, type-aware lint, sibling tests, v2 gate, shape
//   siso-check.ts --inner                 the fast clock: typecheck, oxlint, ast-grep-scan, gates (--full: default)
//   siso-check.ts --push                  before a push: every wall but bench; proofs checked fresh
//   siso-check.ts --ci                    CI's heavy job: every wall but gold-suites (its tests jobs run them); proofs fresh
//   siso-check.ts --cert                  release certify check.json: --push minus gold-suites (pass^k runs them 3x)
//   siso-check.ts --pr                    what --cert checks and CI's pull request job does not already run
// --push and --pr run packages/engine in place of six walls (ast-grep-scan, mock-ratchet, shape, cache-lint, wiring-audit, gitleaks).
// HMAC-SHA256 gate cache (.out/static-cache/, key in <git-common-dir>/siso-cache-key); NEVER_CACHED steps always run.
// Exit: 0 every step green, 1 a step red, 2 bad usage.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, mapBounded, mayAskMemory, nativeTsc, parseJson, readBedrockCi } from '../packages/contract/contract.api.ts';
import { configuredCheckId, localStaticKey, readReceipt, writeReceipt } from '../packages/ci/index.ts';
import { findHostTool } from '../packages/host/index.ts';
import { differences, pointsAt, SIX, withOnePass, type Place } from '../packages/engine/index.ts';
import {
  changedFiles, COMPILE_CACHE, FAST_START, formatCompactCheckResult, isCompactMode, siblingTests, startFast, treeKey,
} from '../packages/testloop/index.ts';
import {
  anotherAccountIsRefused, deadServiceDoesNotHoldTheCaller, emptyBackupIsRefused, frontKeepsItsOwnSecrets, longWorkIsNotStartedTwice,
  oneKeyOneWrite, publishedPhotoHasNoPlace, signedOutStaysOut, strangersCannotLockTheOwnerOut, unknownOutcomeIsNotResent, type Verdict,
} from '../packages/gates/app-checks/index.ts';
import { tapFailures } from '../packages/teeth/index.ts';

export interface Step { readonly name: string; readonly cmd: readonly string[]; readonly cache?: boolean }
export interface StepResult {
  readonly name: string; readonly ok: boolean; readonly ms: number; readonly cached: boolean;
  readonly exit: number | null; readonly tail: string;
}

const NODE = process.execPath;
const GUARD_RUNNER = 'packages/scar-promote/vaccines/bin/siso-scar-guards.ts';
const GATES = 'packages/gates/bin/siso-gates.ts';
const LIVE_FAST_SH = 'packages/lint/live-types/bin/live-types-fast.sh';
const LIVE_PIN = 'packages/lint/live-types/pin.json';
const SISO_TYPES = 'bin/siso-types.ts';
const OXLINT_CONFIG = 'packages/lint/oxlint.json';
const ROOT_CODE = /\.(?:[mc]?[jt]sx?|html|htm|xhtml)$/;

/** The tool, from node_modules/.bin, or null when it is not installed. */
const tool = (repo: string, name: string): string | null => { const p = join(repo, 'node_modules', '.bin', name); return existsSync(p) ? p : null; };

/** TypeScript 7 when installed (contract/compiler.ts), else whatever `tsc` the repo has. */
export const typecheckTool = (repo: string): string => nativeTsc(repo) ?? tool(repo, 'tsc') ?? 'tsc';

/** True when this checkout has the live-types door and its pinned resident binary is already cached on this host. */
export function liveTypesReady(repo: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!mayAskMemory(env)) return false;
  if (!existsSync(join(repo, LIVE_FAST_SH)) || !existsSync(join(repo, SISO_TYPES))) return false;
  const pinFile = join(repo, LIVE_PIN);
  if (!existsSync(pinFile)) return false;
  let parsed: unknown;
  try { parsed = parseJson(readFileSync(pinFile, 'utf8')); } catch { return false; }
  if (!isRecord(parsed) || !isRecord(parsed['binaries'])) return false;
  const want = parsed['binaries'][`${process.platform}-${process.arch}`];
  if (typeof want !== 'string' || !/^[0-9a-f]{64}$/.test(want)) return false;
  const cache = env['XDG_CACHE_HOME'] || join(homedir(), '.cache');
  return existsSync(join(cache, 'live-types', want, 'live-types'));
}

/** Plain top-level folders equivalent to `. .agents` for the resident linter, or null when root-level code files exist. */
export function liveScanDirs(repo: string): string[] | null {
  if (!existsSync(repo)) return null;
  const entries = readdirSync(repo, { withFileTypes: true });
  if (entries.some((e) => !e.isDirectory() && ROOT_CODE.test(e.name))) return null;
  const dirs = entries
    .filter((e) => e.isDirectory() && (e.name === '.agents' || (!e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'scratch')))
    .map((e) => e.name)
    .toSorted();
  return dirs.length > 0 ? dirs : null;
}

/** The typecheck of the two loops an agent waits on (--fast, --inner): the resident live-types daemon when cached locally,
 *  else Theo Browne's Rust port when installed. It never has the last word: verify, --push, --ci and --cert keep tsgo. */
export function quickTypecheck(repo: string, step: Step, env: NodeJS.ProcessEnv = process.env): Step {
  if (liveTypesReady(repo, env)) return { name: step.name, cmd: ['sh', join(repo, LIVE_FAST_SH), '-p', 'tsconfig.json'] };
  const rust = tool(repo, 'tsc-rs');
  return rust ? { name: step.name, cmd: [rust, '-p', 'tsconfig.json'] } : step;
}

/** Local --fast/--inner oxlint: routes through the resident live-types daemon when cached, with automatic cold fallback. */
export function quickOxlint(repo: string, step: Step, targets: readonly string[] | null, env: NodeJS.ProcessEnv = process.env): Step {
  if (targets !== null && targets.length > 0 && liveTypesReady(repo, env)) {
    return {
      name: step.name,
      cmd: [NODE, join(repo, SISO_TYPES), 'oxlint', '-c', OXLINT_CONFIG, '--format', 'unix', '--ignore-pattern', '**/fixtures/**', ...targets],
    };
  }
  return step;
}

/** Local --fast/--inner ast-grep: routes through the resident live-types daemon when cached, with automatic cold fallback. */
export function quickAstGrep(repo: string, step: Step, targets: readonly string[] | null, env: NodeJS.ProcessEnv = process.env): Step {
  if (targets !== null && targets.length > 0 && liveTypesReady(repo, env)) {
    return {
      name: step.name,
      cmd: [NODE, join(repo, SISO_TYPES), 'lint', '--config', 'sgconfig.yml', '--error', '--ignore', 'fixtures', ...targets],
    };
  }
  return step;
}

/** Every step's environment: the caller's, minus the parent test context, with TZ pinned to UTC (Frontier-1 B). */
export function stepEnv(base: NodeJS.ProcessEnv = process.env, flags: string = FAST_START): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, TZ: 'UTC' };
  if (!mayAskMemory(base)) env['SISO_LIVE_OFF'] = '1'; // the step cannot see that a test started it
  delete env['NODE_TEST_CONTEXT'];
  delete env['SISO_OSS_DENY_FILE']; // oss-check here is the canary run, which accepts no history; the private list is siso ship's
  env['NODE_COMPILE_CACHE'] ??= COMPILE_CACHE;
  // As siso-test starts its tests: the types of a file are taken off once, not in every process of every step.
  startFast(env, flags);
  return env;
}

/** A step for a host tool that is not installed: it fails (closed) with the fix, never passes by not running. */
const missing = (name: string, fix: string): readonly string[] =>
  [NODE, '-e', `process.stderr.write(${JSON.stringify(`${name} is MISSING: ${fix}\n`)}); process.exitCode = 1;`];

/** The shell hooks shellcheck reads (the entries .claude/settings.json runs). */
function hookScripts(repo: string): string[] {
  const dir = join(repo, '.agents', 'hooks');
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.sh')).toSorted().map((f) => join('.agents', 'hooks', f)) : [];
}

const LINT = 'packages/lint/typeaware-and-deadcode.ts';
const OX = ['--ignore-pattern', '**/fixtures/**', '.', '.agents'];
/** Every gate's suite but multistream-gate: that one guards scars, so old-bugs runs it, and fails on a skip as well. */
const GOLD = ['packages/*/!(multistream)-gate.test.ts', 'packages/*/*/!(multistream)-gate.test.ts', 'packages/rewrite-gates/**/*.test.ts'];
function consumerSteps(repo: string, configPath?: string): Step[] | undefined {
  // A checkout cannot replace the kernel's own enforcement plan by adding a config.
  if (realpathSync(repo) === resolve(import.meta.dirname, '..')) {
    if (configPath !== undefined) throw new Error('consumer config cannot replace kernel checks');
    return undefined;
  }
  const plan = readBedrockCi(repo, configPath);
  if (!plan && configPath === undefined) return undefined;
  if (!plan?.steps.length) throw new Error('bedrock-ci.json needs checks for siso-check');
  return plan.steps.map(({ name, cmd }) => ({
    name, cmd, cache: configuredCheckId(plan.steps, cmd[0] ?? '', cmd.slice(1)) === name,
  }));
}

export function steps(repo: string): Step[] {
  const configured = consumerSteps(repo);
  if (configured) return configured;
  const tsc = typecheckTool(repo);
  const oxlint = tool(repo, 'oxlint') ?? 'oxlint';
  const sg = tool(repo, 'ast-grep') ?? 'ast-grep';
  const knip = tool(repo, 'knip');
  const shellcheck = findHostTool('shellcheck', 'SHELLCHECK', { dir: 'shellcheck', inner: (v) => `shellcheck-v${v}/shellcheck` });
  const actionlint = findHostTool('actionlint', 'ACTIONLINT', { dir: 'aqua-rhysd-actionlint', inner: () => 'actionlint' });
  const gitleaks = findHostTool('gitleaks', 'GITLEAKS', { dir: 'gitleaks', inner: () => 'gitleaks' });
  const workflows = ['.github/workflows/verify.yml', 'packages/teeth/templates/verify.yml'].filter((f) => existsSync(join(repo, f)));
  // TypeScript 7 keeps its incremental state under .out (ignored by the tree key), so a warm re-check skips unchanged files.
  const incremental = tsc === nativeTsc(repo) ? ['--incremental', '--tsBuildInfoFile', '.out/tsgo.tsbuildinfo'] : [];
  return [
    { name: 'typecheck', cmd: [tsc, '-p', 'tsconfig.json', ...incremental] },
    // Path A: oxlint.json sets denyWarnings false, so its few `warn` rules (max-lines-per-function) are advisory;
    // every locked rule stays at error (packages/teeth/lint-lock.json).
    { name: 'oxlint', cmd: [oxlint, '-c', 'packages/lint/oxlint.json', ...OX] },
    { name: 'oxlint-typeaware', cmd: [oxlint, '-c', 'packages/lint/oxlint.typeaware.json', '--type-aware', '--deny-warnings', ...OX] },
    { name: 'knip', cmd: knip ? [NODE, 'packages/lint/bin/siso-knip.ts', knip, '--no-progress'] : missing('knip', 'npm ci') },
    { name: 'actionlint', cmd: actionlint && shellcheck
      ? [actionlint, '-shellcheck', shellcheck, ...workflows]
      : missing('actionlint or shellcheck', 'install them (set ACTIONLINT / SHELLCHECK to the binaries)') },
    { name: 'shellcheck', cmd: shellcheck ? [shellcheck, '-x', '-s', 'sh', '-P', 'SCRIPTDIR', ...hookScripts(repo)]
      : missing('shellcheck', 'install it (or set SHELLCHECK)') },
    { name: 'gitleaks', cmd: gitleaks ? [gitleaks, 'dir', '--no-banner', '--redact', '.'] : missing('gitleaks', 'install it (or set GITLEAKS)') },
    // Named for what it proves: that the scanner works, on a list of made-up words. The private list is siso ship's and CI's own step.
    { name: 'oss-check (practice list)',
      cmd: [NODE, 'bin/siso-oss-check.ts', '--repo', '.', '--accept', '.github/oss-accept.txt', '--require-deny',
        '--deny-file', 'bin/fixtures/oss-canary-deny.txt'] },
    { name: 'locks', cmd: [NODE, 'packages/teeth/bin/siso-locks.ts', '--repo', '.'] },
    { name: 'shape', cmd: [NODE, 'bin/siso-format-check.ts'] },
    { name: 'doc-gc', cmd: [NODE, 'bin/siso-doc-gc.ts'] },
    { name: 'cache-lint', cmd: [NODE, 'bin/siso-cache-lint.ts'] },
    { name: 'tool-catalog', cmd: [NODE, 'bin/siso-tool-catalog.ts'] },
    { name: 'ast-grep-test', cmd: [sg, 'test', '--skip-snapshot-tests'] },
    { name: 'ast-grep-scan', cmd: [sg, 'scan', '--error', '--globs', '!**/fixtures/**', '--globs', '!node_modules/**', '.', '.agents'] },
    { name: 'gates', cmd: [NODE, GATES, '--repo', '.', '--fail-below', 'T3'] },
    // Every `@requires` / `@ensures` comment, proved for every input; a file unchanged since its proof costs nothing.
    { name: 'every-input', cmd: [NODE, 'packages/formal/every-input.ts'] },
    { name: 'every-test-runs', cmd: [NODE, 'packages/truth/bin/siso-every-test-runs.ts', '--repo', '.'] },
    // A repo with SCARS.json executes each `.test.ts` machineGuard it names (every-test-runs only proves something runs it), and each
    // again with its own old bug put back: then it must go red. A new row has to bring its bug.
    ...(existsSync(join(repo, 'SCARS.json'))
      ? [{ name: 'old-bugs', cmd: [NODE, GUARD_RUNNER, '--replant', '--guards', '--base', 'last-release'] }] : []),
    { name: 'fixtures-immutability', cmd: [NODE, '.agents/hooks/fixtures-immutability.ts', '--', NODE, '--test', 'packages/gates/gate-fixtures.test.ts'] },
    { name: 'unsourced-numbers', cmd: [NODE, 'bin/siso-unsourced-numbers.ts', '--check', '--retired',
      'corpus/RETIRED-CLAIMS.json', 'AGENTS.md', 'GOALS', 'GOD-QUESTIONS', 'FIRST-PRINCIPLES-OS.md'] },
    { name: 'stack', cmd: [NODE, 'bin/siso-stack.ts', 'check'] },
    { name: 'bugs', cmd: [NODE, 'bin/siso-bugs.ts', '--check'] },
    { name: 'god-questions', cmd: [NODE, 'packages/knowledge/god-questions/bin/siso-gq-project.ts', '--registry', 'GOD-QUESTIONS/registry', '--check'] },
    { name: 'radar', cmd: [NODE, 'packages/radar/bin/siso-radar-bench.ts', '--check'] },
    { name: 'repo-map', cmd: [NODE, 'packages/fleet/map-gen.ts', '--repo', '.', '--check'] },
    { name: 'skills', cmd: [NODE, 'evals/verify-skills.ts'] },
    // Its inputs change with every version bump (package-lock.json, then the radar's receipt), and only a test in certification said so.
    { name: 'compute-catalogue', cmd: ['python3', '-I', 'skills/agent-compute-ecosystem/build.py', '--check'] },
    { name: 'bench', cmd: [NODE, 'bin/siso-bench.ts', '--check', '--runs', '3', '--multiplier', process.env['CI'] ? '4' : '3'] },
    { name: 'crater', cmd: [NODE, '--test', 'packages/kit/crater.test.ts'] },
    { name: 'wiring-audit', cmd: [NODE, 'packages/fleet/bin/wiring-audit.ts', '.', '--strict-wiring'] },
    { name: 'knowledge', cmd: [NODE, '--test', 'packages/knowledge/knowledge.test.ts'] },
    { name: 'knip-production', cmd: [NODE, LINT, 'deadcode', '--production'] },
    { name: 'mock-ratchet', cmd: [NODE, 'packages/lint/mock-ratchet.ts', '--repo', '.', '--base', 'trunk'] },
    { name: 'ast-grep-coverage', cmd: [NODE, LINT, 'rule-tests', 'sgconfig.yml', 'packages/lint/ast-grep/opt-in/sgconfig.yml'] },
    { name: 'gold-suites', cmd: [NODE, '--test', ...GOLD, 'packages/deploy/shadow/shadow.test.ts', 'packages/truth/test/rewrite-parity.test.ts'] },
  ];
}

/** Steps that always run: a forged cache entry (the key is readable by the same user) must not stand in for them. */
export const NEVER_CACHED: ReadonlySet<string> = new Set([
  'locks', 'gates', 'bench', 'crater', 'wiring-audit', 'gold-suites', 'old-bugs', 'one-pass',
]);

export const CACHE_KEY_FILE = 'siso-cache-key';
/** Shared repo HMAC cache key from <git common dir>/siso-cache-key (0600, 32 random bytes); null outside git. */
export function cacheKey(repo: string): Buffer | null {
  const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: repo, encoding: 'utf8', timeout: 15_000 });
  if (common.status !== 0) return null;
  const file = resolve(repo, common.stdout.trim(), CACHE_KEY_FILE);
  try { writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' }); } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) return null;
  }
  try { const k = readFileSync(file, 'utf8').trim(); return /^[0-9a-f]{64}$/.test(k) ? Buffer.from(k, 'hex') : null; } catch { return null; }
}

function signedKeys(repo: string, key: Buffer, content: string) {
  const runner = createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex');
  const digest = localStaticKey(repo, content, stepEnv(), runner);
  return (name: string, cmd: readonly string[]) => createHmac('sha256', key).update(digest(name, cmd)).digest('hex');
}

function runStep(repo: string, step: Step, env: NodeJS.ProcessEnv): Promise<StepResult> {
  const t0 = performance.now();
  return new Promise((done) => {
    const fin = (exit: number | null, tail: string): void =>
      done({ name: step.name, ok: exit === 0, ms: Math.round(performance.now() - t0), cached: false, exit, tail });
    const [cmd, ...rest] = step.cmd;
    // TAP on every Node: 23+ prints spec, whose failures tapFailures cannot name.
    const args = rest[0] === '--test' && !rest.some((a) => a.startsWith('--test-reporter')) ? ['--test', '--test-reporter=tap', ...rest.slice(1)] : rest;
    let child;
    try {
      child = spawn(cmd ?? '', args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      fin(null, `${String(e)} (wrong-platform binary? run npm ci)`);
      return;
    }
    let out = '';
    const keep = (d: Buffer): void => { out += d.toString(); if (out.length > 4e6) out = out.slice(-2e6); };
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    child.on('error', (e) => fin(null, String(e)));
    child.on('close', (code) => {
      const last = out.split('\n').slice(-25).join('\n'), why = code === 0 ? [] : tapFailures(out);
      fin(code, why.length ? `${why.join('\n')}\n...\n${last}` : last);
    });
  });
}

/** `start` runs one step; a test may answer for the programs instead. */
export async function runOnce(repo: string, list: readonly Step[], useCache: boolean, start = runStep): Promise<{ results: StepResult[]; ms: number }> {
  // The steps no kept verdict may answer for load no kept code either: theirs is made in this run and goes with it.
  const own = mkdtempSync(join(tmpdir(), 'siso-check-'));
  const env = stepEnv(), ownEnv = { ...env, NODE_COMPILE_CACHE: own };
  try {
    return await runList(repo, list, useCache, (s) => start(repo, s, NEVER_CACHED.has(s.name) ? ownEnv : env));
  } finally { rmSync(own, { recursive: true, force: true }); }
}

const HEAVY = ['gold-suites', 'crater', 'oss-check (practice list)', 'gates', 'knip', 'knip-production', 'oxlint-typeaware', 'gitleaks'];
/** The longest first: begun last, one of them ends the run alone. */
export function startOrder(list: readonly Step[]): Step[] {
  const first = ['gold-suites', 'old-bugs', ...HEAVY];
  const rank = (s: Step): number => (first.includes(s.name) ? first.indexOf(s.name) : first.length);
  return list.filter((s) => s.name !== 'bench').toSorted((a, b) => rank(a) - rank(b));
}

type Run = (s: Step) => Promise<StepResult>;
async function runList(repo: string, list: readonly Step[], useCache: boolean, run: Run): Promise<{ results: StepResult[]; ms: number }> {
  const t0 = performance.now();
  const dir = join(repo, '.out', 'static-cache');
  const key = useCache ? cacheKey(repo) : null;
  const runAll = async (fn: (s: Step) => Promise<StepResult>): Promise<StepResult[]> => {
    const order = new Map(list.map((s, i) => [s.name, i]));
    const work = startOrder(list), slots = availableParallelism(), par: StepResult[] = [];
    // Cap heavy whole-repo steps on constrained devices so typecheck/oxlint-typeaware/knip/gates do not thrash RAM or CPU.
    const heavyCap = Math.max(1, Math.floor(slots / 2));
    let heavyInFlight = 0;
    // A slot takes the first step it may start now. It ends when only heavy ones are left at the cap: the slots running those take them.
    const take = (): Step | undefined => {
      const i = work.findIndex((w) => heavyInFlight < heavyCap || !HEAVY.includes(w.name));
      return i < 0 ? undefined : work.splice(i, 1)[0];
    };
    async function slot(): Promise<void> {
      for (let s = take(); s; s = take()) {
        const weight = HEAVY.includes(s.name) ? 1 : 0;
        heavyInFlight += weight;
        try { par.push(await fn(s)); } finally { heavyInFlight -= weight; }
      }
    }
    await mapBounded(Array.from({ length: slots }), slots, slot);
    const solo = list.find((s) => s.name === 'bench');
    const all = solo ? [...par, await fn(solo)] : par;
    return all.toSorted((a, b) => (order.get(a.name) ?? 999) - (order.get(b.name) ?? 999));
  };
  if (!key) return { results: await runAll(run), ms: Math.round(performance.now() - t0) };
  const tree = treeKey(repo, null);
  const stepKey = signedKeys(repo, key, tree.content);
  const eligible = (s: Step) => !NEVER_CACHED.has(s.name) && s.cache !== false;
  const results = await runAll((s) => (eligible(s) && readReceipt(dir, stepKey(s.name, s.cmd), s.name)
    ? Promise.resolve({ name: s.name, ok: true, ms: 0, cached: true, exit: 0, tail: '' }) : run(s)));
  // An edit during the run cannot earn a receipt for either tree.
  const after = treeKey(repo, null);
  const finalKey = signedKeys(repo, key, after.content);
  for (const r of results) {
    const s = list.find((candidate) => candidate.name === r.name);
    if (!r.ok || r.cached || !s || !eligible(s)) continue;
    const id = stepKey(s.name, s.cmd);
    if (id === finalKey(s.name, s.cmd)) writeReceipt(dir, id, s.name, r.ms);
  }
  return { results, ms: Math.round(performance.now() - t0) };
}

export { changedFiles, siblingTests };

/** The named paths that are not on disk and never were: a slip in the name. A deleted file is known to git, so it is not one. */
function neverThere(repo: string, files: readonly string[]): string[] {
  const known = (f: string): boolean => {
    const log = spawnSync('git', ['-C', repo, 'log', '-1', '--format=%h', '--', f], { encoding: 'utf8' });
    return log.status === 0 && log.stdout !== '';
  };
  return files.filter((f) => !existsSync(join(repo, f)) && !known(f));
}

/**
 * typecheck always; oxlint, ast-grep and sibling tests over `files` only (none when no code file changed). With code, also the two
 * quick walls that most often turned a pull request red on their own (`siso ci lessons`): type-aware lint and the v2 gate on what
 * changed, and shape.
 */
export function fastSteps(repo: string, files: readonly string[], env: NodeJS.ProcessEnv = process.env): Step[] {
  const all = steps(repo);
  const pick = (n: string): Step | undefined => all.find((s) => s.name === n);
  const tsc = pick('typecheck');
  const ox = pick('oxlint');
  const sg = pick('ast-grep-scan');
  const out: Step[] = [];
  const scanFiles = files.filter((f) => !/(?:^|\/)fixtures\//.test(f) && existsSync(join(repo, f)));
  if (tsc) out.push(quickTypecheck(repo, tsc, env));
  const code = scanFiles.filter((f) => /\.[cm]?[jt]sx?$/.test(f)); // oxlint fails when it is given nothing it can lint
  if (ox && code.length) {
    const coldOx: Step = { name: 'oxlint', cmd: [...ox.cmd.slice(0, ox.cmd.indexOf('.')), ...code] };
    out.push(quickOxlint(repo, coldOx, code, env));
  }
  if (sg && scanFiles.length) {
    const coldSg: Step = { name: 'ast-grep-scan', cmd: [...sg.cmd.slice(0, sg.cmd.indexOf('.')), ...scanFiles] };
    out.push(quickAstGrep(repo, coldSg, scanFiles, env));
  }
  const tests = [...new Set(files.flatMap((f) => siblingTests(repo, f)))].filter((f) => existsSync(join(repo, f)));
  if (tests.length) out.push({ name: 'tests', cmd: [NODE, '--test', ...tests] });
  const gates = pick('gates'), shape = pick('shape');
  // A consumer may call another tool `gates`: only ours knows these flags.
  if (gates?.cmd.includes(GATES) && code.length) out.push({ name: gates.name, cmd: [...gates.cmd, '--only', 'v2', '--changed'] });
  if (shape && code.length) out.push(shape);
  // Its rules need the types, so only it sees an object made into '[object Object]' or a promise nobody waits for.
  const typed = pick('oxlint-typeaware'), at = typed?.cmd.indexOf('.') ?? -1;
  if (typed && at > 0 && code.length) out.push({ name: typed.name, cmd: [...typed.cmd.slice(0, at), ...code] });
  return out;
}

/** The inner (fast-clock) loop: the four walls an edit most often breaks, scoped to changed files for gates (~600ms). */
export const INNER: readonly string[] = ['typecheck', 'oxlint', 'ast-grep-scan', 'gates'];
export function innerSteps(repo: string, env: NodeJS.ProcessEnv = process.env): Step[] {
  const dirs = liveTypesReady(repo, env) ? liveScanDirs(repo) : null;
  return steps(repo).filter((s) => INNER.includes(s.name)).map((s) => {
    if (s.name === 'typecheck') return quickTypecheck(repo, s, env);
    if (s.name === 'oxlint') return quickOxlint(repo, s, dirs, env);
    if (s.name === 'ast-grep-scan') return quickAstGrep(repo, s, dirs, env);
    if (s.name === 'gates') return { name: s.name, cmd: [...s.cmd, '--changed'] };
    return s;
  });
}
const fresh = (repo: string, drop: readonly string[]): Step[] => steps(repo).filter((s) => !drop.includes(s.name));
/** Only the old bugs a change since the last release can reach. Certification and main put every one of them back. */
const nearBugs = (s: Step): Step => (s.name === 'old-bugs' ? { name: s.name, cmd: [...s.cmd, '--touched'] } : s);
/** The pre-push clock: every wall but bench; receipts are checked fresh. */
export const pushSteps = (repo: string): Step[] => fresh(repo, ['bench']).map(nearBugs);
/** CI's heavy job: its proofs matrix re-proves every receipt live and its tests jobs run the gold suites (workflow/ci-clock). */
export const ciSteps = (repo: string): Step[] => fresh(repo, ['gold-suites']);
/** Release certify check.json: every static/lock/gate wall, without bench or gold-suites (pass^k runs them 3x). */
export const certSteps = (repo: string): Step[] => fresh(repo, ['bench', 'gold-suites']);
/** Walls the pull request job runs on lines of its own, then the three that need a scanner it does not install. */
const PR_ELSEWHERE = new Set(['typecheck', 'oxlint', 'gates', 'oss-check (practice list)', 'locks',
  'gitleaks', 'actionlint', 'shellcheck']);
/**
 * Tests that hold a rule over the whole repository, so a change to any file can break them and no test beside it says so. On 28 and 29 Dec
 * 2026 one of them was red in 57 of the 85 runs with a red test, nearly all in the queue, and in 24 nothing else was.
 */
export const REPO_RULES: readonly string[] = [
  'test/repo.test.ts', 'test/artifacts-manifest.test.ts', 'test/ci-preflight-and-scar-rule.test.ts', 'packages/app/app.test.ts',
  'packages/contract/write-file-callers.test.ts', 'packages/rewrite-gates/bedrock-feedback.test.ts',
  'packages/teeth/workflow-credentials.test.ts', 'bin/siso-basics-elapsed.test.ts', 'bin/siso-frontdoor-counts.test.ts',
  'bin/siso-bedrock-mcp.test.ts',
];
const repoRules = (repo: string): Step[] => {
  const there = REPO_RULES.filter((f) => existsSync(join(repo, f)));
  return there.length ? [{ name: 'repo-rules', cmd: [NODE, '--test', ...there] }] : [];
};
/** A pull request meets certification's other walls here, not minutes into a certification run. */
export const prSteps = (repo: string): Step[] =>
  [...certSteps(repo).filter((s) => !PR_ELSEWHERE.has(s.name)).map(nearBugs), ...repoRules(repo)];

/**
 * Where One Pass (packages/engine) answers for six of the walls, and where it runs beside them as a second opinion: ship and a pull
 * request take its word, the merge queue, certification and main do not until it has agreed with them for a month (2027-01-24).
 */
export function onePassPlace(clock: { push?: boolean; pr?: boolean; ci?: boolean; cert?: boolean }, event: string | undefined): Place | null {
  if (clock.push || (clock.pr && event !== 'merge_group')) return 'instead';
  return clock.pr || clock.ci || clock.cert ? 'beside' : null;
}

function treeSha(repo: string, given: string | undefined): string | null {
  if (given) return given;
  const r = spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repo, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** A client can run Bedrock's guards without vendoring the runner or keeping Bedrock release tags. */
async function scarProblem(repo: string): Promise<string | null> {
  const { loadRepoVaccines } = await import('../packages/scar-promote/vaccines/index.ts');
  const { scarCount, malformedScars, guardPaths } = loadRepoVaccines(repo);
  if (!existsSync(join(repo, 'SCARS.json'))) return 'missing ledger';
  if (malformedScars > 0) return 'invalid ledger or scar entry';
  if (scarCount === 0) return 'ledger contains no scars';
  return guardPaths.some((path) => path.endsWith('.test.ts')) ? null : 'no executable test guard';
}

// Run consumer adapters in the ordinary worker environment, outside the evidence signer.
async function checkApp(file: string): Promise<number> {
  const probes = {
    anotherAccountIsRefused, deadServiceDoesNotHoldTheCaller, emptyBackupIsRefused, frontKeepsItsOwnSecrets, longWorkIsNotStartedTwice,
    oneKeyOneWrite, publishedPhotoHasNoPlace, signedOutStaysOut, strangersCannotLockTheOwnerOut, unknownOutcomeIsNotResent,
  };
  type Adapters = { [K in keyof typeof probes]?: Parameters<typeof probes[K]>[0] };
  const adapters: Adapters = await import(pathToFileURL(realpathSync(file)).href);
  const names = Object.keys(adapters);
  if (!names.length || names.some(name => !Object.hasOwn(probes, name))) throw new Error('app-checks needs named check adapters');
  const results = [];
  for (const name of Object.keys(probes) as (keyof Adapters)[]) {
    if (!Object.hasOwn(adapters, name)) continue;
    const run = probes[name] as (app: NonNullable<Adapters[typeof name]>) => Promise<Verdict>;
    const adapter = adapters[name];
    if (!adapter) throw new Error('missing app-checks adapter');
    const { check, status } = await run(adapter);
    results.push({ check, status });
  }
  process.stdout.write(JSON.stringify(results) + '\n');
  return results.every(row => row.status === 'held') ? 0 : 1;
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 2 && argv[0] === '--app-checks' && argv[1]) return checkApp(argv[1]);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      'usage: siso-check.ts [--json] [--compact] [--runs N] [--out FILE] [--tree SHA]'
      + ' [--no-cache] [--only a,b] [--repo DIR] [--config-path FILE] [--require-scars]'
      + ' [--fast [--only-tests] [file...] | --inner | --push | --ci | --cert | --full]\n',
    );
    return 0;
  }
  let v: {
    json?: boolean; compact?: boolean; runs?: string; out?: string; tree?: string; 'no-cache'?: boolean; only?: string;
    repo?: string; fast?: boolean; 'only-tests'?: boolean; inner?: boolean; push?: boolean; ci?: boolean;
    cert?: boolean; pr?: boolean; full?: boolean; 'require-scars'?: boolean; 'config-path'?: string;
  };
  let positionals: string[];
  try {
    ({ values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      json: { type: 'boolean' }, compact: { type: 'boolean' }, runs: { type: 'string' }, out: { type: 'string' },
      tree: { type: 'string' }, 'no-cache': { type: 'boolean' }, only: { type: 'string' }, repo: { type: 'string' },
      'only-tests': { type: 'boolean' }, fast: { type: 'boolean' }, 'config-path': { type: 'string' },
      inner: { type: 'boolean' }, push: { type: 'boolean' }, ci: { type: 'boolean' },
      cert: { type: 'boolean' }, pr: { type: 'boolean' }, full: { type: 'boolean' }, 'require-scars': { type: 'boolean' },
    } }));
  } catch (e) {
    process.stderr.write(`siso-check: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const repo = resolve(v.repo ?? '.');
  const requireScars = v['require-scars'] === true;
  if (requireScars) {
    const problem = await scarProblem(repo);
    if (problem) {
      process.stderr.write(`SCARS.json:1 [REQUIRE_SCARS] ${problem}. `
        + 'Fix: add a siso.scars/1 ledger with a scars entry naming id, title and a .test.ts machineGuard.\n');
      return 1;
    }
  }
  const runs = Number(v.runs ?? 1);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) { process.stderr.write('siso-check: --runs takes 1..10\n'); return 2; }
  // --fast with no file checks what the work tree changed (git status): the Stop hook's `npm run check:fast`.
  const fastFiles = v.fast && !positionals.length ? changedFiles(repo) : positionals;
  if (v.fast && fastFiles === null) { process.stderr.write('siso-check: --fast with no file needs a git work tree (or name the files)\n'); return 2; }
  const slips = v.fast ? neverThere(repo, positionals) : [];
  if (slips.length) { process.stderr.write(`siso-check: no such file: ${slips.join(', ')}\n`); return 2; }
  const pick = 'siso-check: pick one of --fast, --inner, --push, --ci, --cert, --pr, --full\n';
  if ([v.fast, v.inner, v.push, v.ci, v.cert, v.pr, v.full].filter(Boolean).length > 1) { process.stderr.write(pick); return 2; }
  let configured: Step[] | undefined;
  try { configured = consumerSteps(repo, v['config-path']); }
  catch (e) { process.stderr.write(`siso-check: ${String(e)}\n`); return 2; }
  let list: Step[];
  if (configured) list = configured;
  else if (v.fast) list = fastSteps(repo, fastFiles ?? []);
  else if (v.inner) list = innerSteps(repo);
  else if (v.push) list = pushSteps(repo);
  else if (v.ci) list = ciSteps(repo);
  else if (v.cert) list = certSteps(repo);
  else if (v.pr) list = prSteps(repo);
  else list = steps(repo);
  const place = configured || v.only ? null : onePassPlace(v, process.env['GITHUB_EVENT_NAME']);
  const today = list;
  if (place) {
    const one = await withOnePass(repo, list, steps(repo), place);
    list = one.list;
    if (one.line) process.stderr.write(`siso-check: ${one.line}\n`);
  }
  if (v['only-tests']) {
    if (!v.fast) { process.stderr.write('siso-check: --only-tests requires --fast\n'); return 2; }
    list = list.filter((s) => s.name === 'tests');
    if (configured && !list.length) { process.stderr.write('siso-check: no tests step configured\n'); return 2; }
    const changedCode = (fastFiles ?? []).some((f) => /\.[cm]?[jt]sx?$/.test(f) && existsSync(join(repo, f)));
    const testBin = join(repo, 'bin', 'siso-test.ts');
    if (list.length === 0 && changedCode && existsSync(testBin)) {
      list = [{ name: 'tests', cmd: [NODE, testBin, '--changed'] }];
    }
  }
  if (requireScars && (!list.some((s) => s.name === 'old-bugs') || !existsSync(join(repo, GUARD_RUNNER)))) {
    list = list.filter((s) => s.name !== 'old-bugs');
    list.push({ name: 'old-bugs', cmd: [NODE, resolve(import.meta.dirname, '..', GUARD_RUNNER), '--repo', repo] });
  }
  if (v.only) {
    const want = v.only.split(',');
    if (requireScars) want.push('old-bugs');
    const unknown = want.filter((n) => !list.some((s) => s.name === n));
    if (unknown.length) { process.stderr.write(`siso-check: unknown step(s) ${unknown.join(', ')}; known: ${list.map((s) => s.name).join(', ')}\n`); return 2; }
    list = list.filter((s) => want.includes(s.name));
  }
  // --runs N measures flakiness, so the cache is off for every run after the first and for --fast.
  const all: { results: StepResult[]; ms: number }[] = [];
  for (let i = 0; i < runs; i++) all.push(await runOnce(repo, list, !v['no-cache'] && !v.fast && i === 0 && runs === 1));
  // One Pass says a finding in a line. The tools it points at (all, if it only broke down) then say it at length, with the way to mend it.
  for (const r of place === 'instead' ? all : []) {
    const red = r.results.find((s) => s.name === 'one-pass' && !s.ok);
    if (!red) continue;
    const at = pointsAt(red.tail), left = today.filter((s) => (at.size ? at.has(s.name) : SIX.has(s.name)) && !r.results.some((x) => x.name === s.name));
    r.results.push(...(await runOnce(repo, left, false)).results);
  }
  const ok = all.every((r) => r.results.every((s) => s.ok));
  for (const l of new Set(all.flatMap((r) => differences(r.results)))) process.stderr.write(`siso-check: ${l}\n`);
  if (v.json || v.out) {
    const body = { schema: 'siso.check/1', tree: treeSha(repo, v.tree), ok, runs: all.map((r) => ({
      exit: r.results.every((s) => s.ok) ? 0 : 1, ms: r.ms, steps: r.results.map(({ tail: _t, ...s }) => s),
    })) };
    const text = `${JSON.stringify(body, null, 1)}\n`;
    if (v.out) { mkdirSync(dirname(resolve(v.out)), { recursive: true }); writeFileSync(resolve(v.out), text); }
    if (v.json) process.stdout.write(text);
  }
  if (!v.json) {
    const compact = isCompactMode(v.compact);
    for (const [i, r] of all.entries()) {
      if (compact) { process.stdout.write(formatCompactCheckResult(r.results, r.ms)); continue; }
      for (const s of r.results) {
        process.stdout.write(`${s.ok ? 'PASS' : 'FAIL'} ${s.name.padEnd(22)} ${s.cached ? 'cached' : `${s.ms} ms`}\n`);
        if (!s.ok) process.stdout.write(`${s.tail.trim().split('\n').map((l) => `  ${l}`).join('\n')}\n`);
      }
      const cached = r.results.filter((s) => s.cached).length;
      const verdict = r.results.every((s) => s.ok) ? 'PASS' : 'FAIL';
      process.stdout.write(`${verdict} run ${i + 1}/${runs}: ${r.results.length} steps (${cached} cached) in ${r.ms} ms wall\n`);
    }
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
