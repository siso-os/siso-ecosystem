import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { field, parseJson } from '../contract/contract.api.ts';
import { checkSqlSafety, findPoolPgBin, PoolDaemon, sockFile } from '../db/index.ts';
import { heal } from '../lint/healer/index.ts';
import { findSandboxBinary, probeSandbox, runSandboxed } from '../host/index.ts';
import { resolveNativeBinary, type NativeTool } from '../host/native-bin.api.ts';
import { loadRepoConfig, runGates } from '../gates/index.ts';
import { narrowTsgolint } from '../lint/tsgolint/index.ts';
import { runMutationGate } from '../teeth/mutation-gate/index.ts';
import { inputFile, type FastGate, type loadCiFastConfig } from './ci-fast-config.ts';
import { checkDevice, defaultDoctorSpec, probeDevice, realDoctorDeps } from './doctor.ts';
import { evictWarm } from './warm-evict.ts';

type Gates = ReturnType<typeof loadCiFastConfig>['gates'];
type Worker = { repo: string; kit: string; env: NodeJS.ProcessEnv };

export function nativeTool({ kit, env }: Worker, name: NativeTool): string | undefined {
  const dirs = [join(kit, 'crates', name, 'target', 'release'), ...(env['PATH'] ?? '').split(delimiter).filter(Boolean)];
  const direct = dirs.map(dir => join(dir, name)).find(path => existsSync(path));
  if (direct) return direct;
  const cacheDir = env['SISO_NATIVE_BIN_DIR'] ?? (env['HOME'] ? join(env['HOME'], '.cache', 'siso-ecosystem', 'bin') : undefined);
  return resolveNativeBinary(name, { env, repoRoot: kit, ...(cacheDir ? { cacheDir } : {}) }) ?? undefined;
}

/** The gates that also exist in TypeScript, for a machine without the native binary. */
const PORTABLE: Partial<Record<FastGate, string>> = { 'doc-links': 'doc-links', secrets: 'secret-scan' };

export async function structural(worker: Worker, binary: string | undefined, ids: readonly FastGate[]) {
  const { repo, env } = worker;
  if (binary) {
    const run = spawnSync(binary, ['--repo', repo, '--json', '--only', ids.join(',')], { env, encoding: 'utf8', timeout: 120_000 });
    if (run.error || run.status === null) throw new Error('native gate execution failed');
    const report = parseJson(run.stdout);
    const gates = field(report, 'gates');
    if (field(report, 'schema') !== 'siso-fast-gates/1' || !Array.isArray(gates) || gates.length !== ids.length ||
      !ids.every(id => gates.some(row => field(row, 'id') === id))) throw new Error('incomplete native gate report');
    const failed = gates.filter(row => field(row, 'ok') !== true).map(row => field(row, 'id'));
    return { ok: !failed.length && run.status === 0 && field(report, 'ok') === true, engine: 'rust', failed };
  }
  const native = ids.filter(id => PORTABLE[id] === undefined);
  if (native.length) throw new Error('install siso-fast-gates to run ' + native.join(', '));
  const result = await runGates(repo, loadRepoConfig(repo), {
    only: ids.flatMap(id => PORTABLE[id] ?? []), today: new Date().toISOString().slice(0, 10),
  });
  const failed = result.findings.filter(f => f.severity === 'error').map(f => f.rule);
  return { ok: !failed.length, engine: 'ts', failed };
}

export function lintRoots({ repo, kit, env }: Worker, plan: NonNullable<Gates['lint']>) {
  const { targets, modules, globals } = plan;
  const request = JSON.stringify({ version: 2, source_overrides: null, configs: [{
    file_paths: targets.map(path => inputFile(repo, path)), rules: [{ name: 'no-floating-promises', options: { ignoreVoid: true } }],
  }] });
  const sources = (paths: string[], kind: 'changed' | 'global' | 'unchanged') => paths.map(path => {
    if (inputFile(repo, path) !== join(repo, path)) throw new Error('expected a regular project path');
    return { path, kind };
  });
  const input = narrowTsgolint(request, {
    root: repo, tsconfig: readFileSync(inputFile(repo, 'tsconfig.json'), 'utf8'),
    sources: [...sources(targets, 'changed'), ...sources(globals, 'global'), ...sources(modules, 'unchanged')],
  });
  const binary = [repo, kit].map(dir => join(dir, 'node_modules/.bin/tsgolint')).find(path => existsSync(path));
  if (!binary) throw new Error('install oxlint-tsgolint');
  const run = spawnSync(binary, ['headless'], { cwd: repo, env, input, timeout: 120_000 });
  if (run.error || run.status !== 0 || run.stderr.length) throw new Error('tsgolint headless failed');
  return { ok: run.stdout.length === 0, narrowed: input !== request, rule: 'no-floating-promises' };
}

export function mutate(repo: string, plan: NonNullable<Gates['mutation']>, cache: string, publish: boolean) {
  const paths = [plan.target, ...plan.tests, ...plan.support];
  const files = Object.fromEntries(paths.map(path => [path, readFileSync(inputFile(repo, path), 'utf8')]));
  return runMutationGate({ ...plan, files, cache: { directory: join(cache, 'mutations'), publish } });
}

// A live socket needs the parent event loop while the consumer runs.
export async function withPool<T>(env: NodeJS.ProcessEnv, run: (socket: string) => Promise<T>): Promise<T> {
  const pgBin = findPoolPgBin(env);
  const stateDir = mkdtempSync(join(tmpdir(), 'ci-pg-'));
  try {
    // The daemon keeps its own bridge unless it is told. Ask for siso-pg-proxy only where it is installed: asked for and absent, it stops.
    const useNativeProxy = env['SISO_PG_PROXY_MODE'] !== 'off' && resolveNativeBinary('siso-pg-proxy') !== null;
    const daemon = await PoolDaemon.start({ stateDir, pgBin, idleMs: 900_000, ringSize: 1, maxClusters: 1, useNativeProxy });
    try {
      await daemon.listen();
      return await run(sockFile(stateDir));
    } finally { await daemon.stop('ci-fast complete'); }
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
}

export function checkHealing(repo: string, targets: readonly string[]) {
  const files = targets.map(file => {
    const { status, applied } = heal(inputFile(repo, file), { write: false });
    return { file, status, applied };
  });
  return { ok: files.every(f => f.status === 'clean' || f.status === 'protected'), files };
}

// Never replay a failed or unavailable confined check as an unrestricted process.
export function checkSandbox(worker: Worker, plan: NonNullable<Gates['sandbox']>, env: NodeJS.ProcessEnv) {
  const entry = inputFile(worker.repo, plan.entry);
  const fallback = (reason: string) => ({ ok: !plan.required, sandbox: 'fallback', ran: false, reason });
  if (process.platform !== 'linux') return fallback('unsupported-os');
  const binary = findSandboxBinary(env) ?? (env['SISO_SANDBOX_BIN'] === undefined ? nativeTool(worker, 'siso-sandbox') : undefined);
  if (!binary) return fallback('missing-binary');
  const probe = probeSandbox(binary);
  if (!probe.ready) return { ...fallback('unavailable'), ok: !plan.required && probe.reason !== 'probe-failed' };
  const ro = ['/usr', '/lib', '/lib64', '/etc/ssl/openssl.cnf', process.execPath, worker.repo].filter(path => existsSync(path));
  const result = runSandboxed([process.execPath, entry], {
    chdir: worker.repo, ro, denyNet: true, envClear: true, env: { TZ: 'UTC' }, timeoutMs: 60_000,
  }, binary);
  return { ok: result.status === 0, sandbox: 'landlock', abi: probe.landlock_abi, status: result.status };
}

/** Migrations through the SQL walls. A missing linter fails the stage unless the contract asks for the static guard alone. */
export function checkSql({ repo, env }: Worker, plan: NonNullable<Gates['sql']>) {
  inputFile(repo, plan.migrations);
  const { ok, filesChecked, statements, findings, problems } = checkSqlSafety({ ...plan, repo, env });
  const log = [...problems.map(text => 'FAIL sql-safety: ' + text),
    ...findings.map(f => `FAIL ${f.rule}: ${f.file}:${String(f.line)} ${f.message}`)].join('\n');
  return { result: { ok, files: filesChecked, statements, findings: findings.length, problems }, log };
}

/** Node, Git, tools and paths this device must have before any work starts. */
export function preflight({ repo, env }: Worker, plan: NonNullable<Gates['doctor']>) {
  const spec = defaultDoctorSpec({ ...plan, paths: plan.paths.map(path => join(repo, path)) });
  const { ok, hash, missing } = checkDevice(spec, probeDevice(spec, realDoctorDeps(env)));
  return { ok, hash, missing: missing.map(({ component, fix }) => ({ component: component.replace(repo + '/', ''), fix: fix.replace(repo + '/', '') })) };
}

/** Hold the warm folders of this machine to their budget. Only a trusted push removes anything, any other run reports. */
export function warmBudget(plan: NonNullable<Gates['evict']>, env: NodeJS.ProcessEnv, apply: boolean) {
  const root = env['SISO_CI_WARM_ROOT'] || join(env['HOME'] || homedir(), '.cache', 'siso-ci', 'warm');
  if (!existsSync(root)) return { ok: true, applied: false, bytesBefore: 0, bytesAfter: 0 };
  const { withinBudget, bytesBefore, bytesAfter, entries } = evictWarm({ ...plan, root, apply, now: Date.now() });
  return { ok: withinBudget && !entries.some(({ fate }) => fate === 'failed'), applied: apply, bytesBefore, bytesAfter };
}
