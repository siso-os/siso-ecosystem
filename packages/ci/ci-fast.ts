// Checks only see a job-local restore. The workflow is the sole writer of shared snapshots.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { parseTimingLog, SPEED_AUDIT_SCHEMA, speedAuditMain } from '../bench/index.ts';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
import { audit } from '../wiring-gate/index.ts';
import { inputFile, loadCiFastConfig, type Clock } from './ci-fast-config.ts';
import { workerEnv } from './engine.ts';

type Config = ReturnType<typeof loadCiFastConfig>;
type Print = (text: string) => void;

function trustedTrunk(env: NodeJS.ProcessEnv): boolean {
  const branch = env['SISO_CI_DEFAULT_BRANCH'];
  return env['GITHUB_ACTIONS'] === 'true' && env['GITHUB_EVENT_NAME'] === 'push' && Boolean(branch)
    && env['GITHUB_REF'] === 'refs/heads/' + branch;
}

function checkEnv(repo: string, clock: Clock, config: Config, env: NodeJS.ProcessEnv) {
  const { runsOn, cacheDir, pgPoolMode } = config.runner;
  const actions = env['GITHUB_ACTIONS'] === 'true';
  if (actions && env['SISO_CI_RUNS_ON'] !== runsOn) throw new Error('runner.runsOn does not match workflow');
  if (clock === 'trunk' && (actions || env['GITHUB_EVENT_NAME']) && !trustedTrunk(env)) {
    throw new Error('trunk requires a push to the default branch');
  }
  const workspace = env['GITHUB_WORKSPACE'];
  if (actions && !workspace) throw new Error('missing runner workspace');
  const root = actions && workspace ? join(workspace, '.out', 'bedrock-trunk') : join(repo, '.out', 'ci', clock);
  const cache = join(root, cacheDir);
  const publish = trustedTrunk(env) && clock === 'trunk' && config.cachePolicy.trunk === 'on-success';
  const mode = publish
    ? { SISO_TSBUILDINFO_WRITE: '1', SISO_PG_SNAP_WRITE: '1' }
    : { SISO_TSBUILDINFO_WRITE: '0', SISO_PG_SNAP_WRITE: '0' };
  const childEnv = workerEnv(env, {
    ...(actions ? { CI: 'true' } : {}),
    SISO_CI_CLOCK: clock, SISO_CI_PROOF_WRITE: '0', SISO_CI_TRUNK_CAS_DIR: join(cache, 'manifests'),
    SISO_TSBUILDINFO_DIR: join(cache, 'ts'), ...mode,
    SISO_PG_PROXY_MODE: pgPoolMode, SISO_PG_SNAP_DIR: join(cache, 'pg'),
    NODE_COMPILE_CACHE: env['NODE_COMPILE_CACHE'] ?? join(repo, '.out', 'node-compile-cache'),
  });
  return { childEnv, publish };
}

function readBaseline(repo: string, path: string) {
  const text = readFileSync(inputFile(repo, path), 'utf8');
  const parsed = parseStrictJson(text);
  const base = parsed.ok ? parsed.value : null;
  if (!isRecord(base) || base['schema'] !== SPEED_AUDIT_SCHEMA || !Array.isArray(base['items']) || !base['items'].length) {
    throw new Error('expected a nonempty speed-audit baseline');
  }
  const ids = new Set<string>();
  for (const item of base['items']) {
    if (!isRecord(item) || typeof item['id'] !== 'string' || !item['id'] || ids.has(item['id'])
      || typeof item['ms'] !== 'number' || item['ms'] <= 0) throw new Error('invalid speed-audit item');
    ids.add(item['id']);
  }
  return { text, ids };
}

function compareSpeed(repo: string, baseline: ReturnType<typeof readBaseline>, log: string): number {
  if (!parseTimingLog(log).some(timing => baseline.ids.has(timing.id))) throw new Error('no matching speed-audit timings');
  const dir = mkdtempSync(join(tmpdir(), 'ci-fast-'));
  try {
    const timings = join(dir, 'checks.log'), file = join(dir, 'baseline.json');
    writeFileSync(file, baseline.text);
    writeFileSync(timings, log);
    return speedAuditMain(['--repo', repo, '--ci-log', timings, '--compare', file, '--fail-on-regression']);
  } finally { rmSync(dir, { force: true, recursive: true }); }
}

export function ciFastMain(args: readonly string[], repo: string, kit: string, env: NodeJS.ProcessEnv, out: Print, err: Print): number {
  const { values } = parseArgs({ args: [...args], options: {
    clock: { type: 'string' }, 'config-path': { type: 'string', default: 'bedrock-ci.json' }, help: { type: 'boolean', short: 'h' },
  } });
  const usage = 'usage: siso ci run --clock edit|pr|trunk [--config-path bedrock-ci.json]\n';
  if (values.help) { out(usage); return 0; }
  const clock = values.clock;
  if (clock !== 'edit' && clock !== 'pr' && clock !== 'trunk') throw new Error(usage.trim());
  const path = values['config-path'];
  const config = loadCiFastConfig(repo, path);
  const { childEnv, publish } = checkEnv(repo, clock, config, env);
  const { wiring, compare } = config.gates;
  if (clock !== 'edit' && wiring) {
    const receipt = audit(inputFile(repo, wiring));
    out(JSON.stringify(receipt) + '\n');
    if (!receipt.ok) return 1;
  }
  const baseline = clock !== 'edit' && compare ? readBaseline(repo, compare) : undefined;
  const script = kit.includes('/node_modules/') ? '.out/speed/siso-check.mjs' : 'bin/siso-check.ts';
  const check = spawnSync(process.execPath, [join(kit, script), '--config-path=' + path, '--only=' + config.clocks[clock].join(','),
    ...(baseline ? ['--no-cache'] : [])], { cwd: repo, env: childEnv, encoding: 'utf8', timeout: 900_000 });
  if (check.error) throw check.error;
  out(check.stdout);
  err(check.stderr);
  if (check.status !== 0) return check.status ?? 1;
  if (baseline && compareSpeed(repo, baseline, check.stdout) !== 0) return 1;
  if (publish && env['GITHUB_OUTPUT']) appendFileSync(env['GITHUB_OUTPUT'], 'publish=true\n');
  return 0;
}
