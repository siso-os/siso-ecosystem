import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { field, isRecord, parseJson, parseStrictJson } from '../contract/contract.api.ts';
import { findPoolPgBin, PoolDaemon, sockFile } from '../db/index.ts';
import { curatorGate, evaluateCostLedger, type SpendEvent } from '../flywheel/index.ts';
import { heal } from '../healer/index.ts';
import { findSandboxBinary, probeSandbox, runSandboxed } from '../host/index.ts';
import { runCmd } from '../truth/index.ts';
import { loadRepoConfig, runGates } from '../gates/index.ts';
import { narrowTsgolint } from '../lint/tsgolint/index.ts';
import { runMutationGate } from '../teeth/mutation-gate/index.ts';
import { inputFile, type loadCiFastConfig } from './ci-fast-config.ts';

type Gates = ReturnType<typeof loadCiFastConfig>['gates'];
type Worker = { repo: string; kit: string; env: NodeJS.ProcessEnv };

export function nativeTool({ kit, env }: Worker, name: string) {
  const dirs = [join(kit, 'crates', name, 'target', 'release'), ...(env['PATH'] ?? '').split(delimiter).filter(Boolean)];
  return dirs.map(dir => join(dir, name)).find(path => existsSync(path));
}

export async function structural(worker: Worker, binary: string | undefined) {
  const { repo, env } = worker;
  if (binary) {
    const ids = ['doc-links', 'secrets'];
    const run = spawnSync(binary, ['--repo', repo, '--json', '--only', ids.join(',')], { env, encoding: 'utf8', timeout: 120_000 });
    if (run.error || run.status === null) throw new Error('native gate execution failed');
    const report = parseJson(run.stdout);
    const gates = field(report, 'gates');
    if (field(report, 'schema') !== 'siso-fast-gates/1' || !Array.isArray(gates) || gates.length !== ids.length ||
      !ids.every(id => gates.some(row => field(row, 'id') === id))) throw new Error('incomplete native gate report');
    const failed = gates.filter(row => field(row, 'ok') !== true).map(row => field(row, 'id'));
    return { ok: !failed.length && run.status === 0 && field(report, 'ok') === true, engine: 'rust', failed };
  }
  const result = await runGates(repo, loadRepoConfig(repo), {
    only: ['doc-links', 'secret-scan'], today: new Date().toISOString().slice(0, 10),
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
    const daemon = await PoolDaemon.start({ stateDir, pgBin, idleMs: 900_000, ringSize: 1, maxClusters: 1, useNativeProxy: false });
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

function document(repo: string, path: string) {
  const parsed = parseStrictJson(readFileSync(inputFile(repo, path), 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value)) throw new Error('expected a JSON object in ' + path);
  return parsed.value;
}

export async function curate({ repo, env }: Worker, plan: NonNullable<Gates['curator']>) {
  const base = inputFile(repo, plan.base), head = inputFile(repo, plan.head);
  const { id, action, paths, moves, merge, target } = document(repo, plan.item);
  if (typeof id !== 'string' || !id || typeof action !== 'string' || !action || !Array.isArray(paths)
    || !paths.length || !paths.every(p => typeof p === 'string' && p.length > 0)
    || typeof moves !== 'string' || !['K', 'E', 'V', 'R', 'L'].includes(moves)
    || typeof merge !== 'string' || !['auto-Z', 'serial-Δ', 'curate'].includes(merge)
    || (target !== undefined && typeof target !== 'string')) throw new Error('invalid curator item');
  const item = { id, action, paths, moves, merge, ...(target === undefined ? {} : { target }) };
  const result = await curatorGate(base, head, item, (cmd, opts) => runCmd(cmd, { ...opts, env }));
  const failed = Object.keys(result.conditions).filter(key => !result.conditions[key]?.ok);
  return { ok: result.verdict === 'ACCEPT', verdict: result.verdict, failed };
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function spend(value: unknown): value is SpendEvent {
  return isRecord(value) && typeof value['clientSlug'] === 'string' && typeof value['route'] === 'string'
    && ['cashCents', 'shadowListCents', 'acceptedChanges', 'slotCapacityUnits', 'slotUsedUnits'].every(key => count(value[key]));
}

export function checkCosts(repo: string, path: string) {
  const { events, clientCapsCents } = document(repo, path);
  if (!Array.isArray(events) || !events.length || !events.every(spend) || !isRecord(clientCapsCents)) throw new Error('invalid cost ledger');
  const caps: Record<string, number> = {};
  for (const [key, cap] of Object.entries(clientCapsCents)) {
    if (!count(cap)) throw new Error('invalid cost cap');
    caps[key] = cap;
  }
  if (events.some(event => !Object.hasOwn(caps, event.clientSlug))) throw new Error('missing cost cap');
  const report = evaluateCostLedger(events, caps);
  return { ok: !report.anyCapExceeded, exceeded: report.clients.filter(row => row.capExceeded).length };
}
