// Checks only see a job-local restore. The workflow is the sole writer of shared snapshots.
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { parseTimingLog, SPEED_AUDIT_SCHEMA, speedAuditMain } from '../bench/index.ts';
import { isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { audit } from '../wiring-gate/index.ts';
import { inputFile, loadCiFastConfig, type Clock } from './ci-fast-config.ts';
import { actions as verifyActions, evidence } from './ci-fast-evidence.ts';
import {
  checkHealing, checkSandbox, checkSql, lintRoots, mutate, nativeTool, preflight, structural, warmBudget, withPool,
} from './ci-fast-stages.ts';
import { workerEnv } from './engine.ts';
import { openFastEnv, type OpenFastEnv } from './fast-env.ts';
import { checkResidency } from './residency.ts';
import { parseShard, shardOfItems, type Shard } from './shard-cli.ts';
import { runTestLane } from './test-lane.ts';
import { digestLog, formatDigest } from './verify-digest.ts';

type Config = ReturnType<typeof loadCiFastConfig>;
type Print = (text: string) => void;

function trustedTrunk(env: NodeJS.ProcessEnv): boolean {
  const branch = env['SISO_CI_DEFAULT_BRANCH'];
  return env['GITHUB_ACTIONS'] === 'true' && env['GITHUB_EVENT_NAME'] === 'push' && Boolean(branch)
    && env['GITHUB_REF'] === 'refs/heads/' + branch;
}

function checkEnv(repo: string, clock: Clock, config: Config, env: NodeJS.ProcessEnv, whole: boolean, fast: OpenFastEnv) {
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
  // One shard proves only its share, and local_only data leaves no copy on somebody else's machine.
  const publish = whole && config.residency?.mode !== 'local_only'
    && trustedTrunk(env) && clock === 'trunk' && config.cachePolicy.trunk === 'on-success';
  const mode = publish
    ? { SISO_TSBUILDINFO_WRITE: '1', SISO_PG_SNAP_WRITE: '1' }
    : { SISO_TSBUILDINFO_WRITE: '0', SISO_PG_SNAP_WRITE: '0' };
  const childEnv = workerEnv(env, {
    ...fast.env,
    ...(actions ? { CI: 'true' } : {}),
    SISO_CI_CLOCK: clock, SISO_CI_PROOF_WRITE: '0', SISO_CI_TRUNK_CAS_DIR: join(cache, 'manifests'),
    SISO_TSBUILDINFO_DIR: join(cache, 'ts'), ...mode,
    SISO_PG_PROXY_MODE: pgPoolMode === 'recycle' ? 'auto' : pgPoolMode, SISO_PG_SNAP_DIR: join(cache, 'pg'),
  });
  return { childEnv, publish, cache };
}

const NOISE = 8192;
/** Output of a failed stage. A long one goes to a file, or on Actions into a closed group, so the digest is what gets read. */
function showOutput(repo: string, name: string, log: string, env: NodeJS.ProcessEnv, out: Print): void {
  if (Buffer.byteLength(log) <= NOISE) { out(log); return; }
  if (env['GITHUB_ACTIONS'] === 'true') { out(`::group::full ${name} log\n${log}\n::endgroup::\n`); return; }
  const file = join('.out', 'ci', 'logs', name + '.log');
  mkdirSync(join(repo, '.out', 'ci', 'logs'), { recursive: true });
  writeFileSync(join(repo, file), log);
  out(`full log: ${file}\n`);
}

/** The slots `siso-proof-passport --issue` signs. A proof this run did not make says so in its digest. */
function passportSlots(rows: readonly { test: string; outputSha256: string }[], scansSecrets: boolean) {
  const absent = (slot: string) => sha256(JSON.stringify({ slot, status: 'not-run' }));
  const scan = scansSecrets ? rows.find(row => row.test === 'fast-gates')?.outputSha256 : undefined;
  return {
    ciProofDigest: sha256(JSON.stringify(rows)), secretScanDigest: scan ?? absent('secretScanDigest'), formalCoresDigest: absent('formalCoresDigest'),
    edgDigest: absent('edgDigest'), visualQaDigest: absent('visualQaDigest'), scarCount: 0,
  };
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

const execute = promisify(execFile);
const sisoTestOf = (kit: string): string => join(kit, kit.includes('/node_modules/') ? '.out/speed/siso-test.mjs' : 'bin/siso-test.ts');

async function runWorker(repo: string, env: NodeJS.ProcessEnv, args: string[]) {
  try {
    const { stdout, stderr } = await execute(process.execPath, args, { cwd: repo, env, timeout: 900_000, maxBuffer: 64 << 20 });
    return { ok: true, stdout, stderr };
  } catch (error) {
    if (!(error instanceof Error) || !('stdout' in error) || !('stderr' in error)) throw error;
    return { ok: false, stdout: String(error.stdout), stderr: String(error.stderr) };
  }
}

// Flywheel belongs to Agent OS. A check-only kit can run without it unless the profile opts in.
async function flywheel(repo: string, kit: string, env: NodeJS.ProcessEnv, stage: 'curator-gate' | 'cost-ledger', files: string[]) {
  const entry = join(kit, 'packages/scar-promote/flywheel/bin/siso-ci-gate.ts');
  if (!existsSync(entry)) throw new Error('this kit does not include the optional flywheel worker');
  const loader = kit.includes('/node_modules/') ? ['--import', join(kit, '.out/speed/load.mjs')] : [];
  const child = await runWorker(repo, env, [...loader, entry, stage, ...files.map(path => inputFile(repo, path))]);
  const parsed = parseStrictJson(child.stdout);
  if (!parsed.ok || !isRecord(parsed.value) || parsed.value['ok'] !== child.ok) throw new Error('invalid flywheel worker result');
  const { verdict, failed, exceeded } = parsed.value;
  if (stage === 'cost-ledger' && typeof exceeded === 'number' && Number.isSafeInteger(exceeded) && exceeded >= 0) {
    return { ok: child.ok && exceeded === 0, exceeded };
  }
  if (stage === 'curator-gate' && (verdict === 'ACCEPT' || verdict === 'REJECT' || verdict === 'VOID')
    && Array.isArray(failed) && failed.every(key => typeof key === 'string')) {
    return { ok: child.ok && verdict === 'ACCEPT' && !failed.length, verdict, failed };
  }
  throw new Error('invalid flywheel worker summary');
}

export async function ciFastMain(args: readonly string[], repo: string, kit: string, env: NodeJS.ProcessEnv, out: Print, err: Print): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: {
    clock: { type: 'string' }, 'config-path': { type: 'string', default: 'bedrock-ci.json' }, shard: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const usage = 'usage: siso ci run --clock edit|pr|trunk [--config-path bedrock-ci.json] [--shard i/N]\n';
  if (values.help) { out(usage); return 0; }
  const clock = values.clock;
  if (clock !== 'edit' && clock !== 'pr' && clock !== 'trunk') throw new Error(usage.trim());
  const path = values['config-path'];
  const config = loadCiFastConfig(repo, path);
  const shard = values.shard === undefined ? undefined : parseShard(values.shard);
  const names = config.clocks[clock], lane = config.tests && names.includes(config.tests.check) ? config.tests : undefined;
  // The files of the test lane are shared out by themselves, so every machine runs that check.
  const plain = names.filter(name => name !== lane?.check), checks = shard ? shardOfItems(plain, shard) : plain;
  if (!checks.length && !lane) throw new Error('--shard has more machines than checks');
  if (shard && shard.count > 1 && config.gates.compare) throw new Error('--shard cannot be combined with speed-audit');
  const quick = openFastEnv(repo, env);
  try {
    return await runClock({ repo, kit, env, out, err, clock, path, config, checks, lane, shard, whole: !shard || shard.count === 1, quick });
  } finally { quick.close(); }
}

interface ClockRun {
  readonly repo: string; readonly kit: string; readonly env: NodeJS.ProcessEnv; readonly out: Print; readonly err: Print;
  readonly clock: Clock; readonly path: string; readonly config: Config;
  /** The checks of this clock, or this machine's share of them. */
  readonly checks: readonly string[]; readonly lane: Config['tests']; readonly shard: Shard | undefined; readonly whole: boolean; readonly quick: OpenFastEnv;
}

async function runClock({ repo, kit, env, out, err, clock, path, config, checks, lane, shard, whole, quick }: ClockRun): Promise<number> {
  const { childEnv, publish, cache } = checkEnv(repo, clock, config, env, whole, quick);
  const { residency } = config, { sql, doctor, evict } = config.gates;
  const { wiring, compare, fast, lint, mutation, app, action, healer, sandbox, curator, costs } = config.gates;
  const recycle = config.runner.pgPoolMode === 'recycle';
  const worker = { repo, kit, env: childEnv };
  const script = join(kit, kit.includes('/node_modules/') ? '.out/speed/siso-check.mjs' : 'bin/siso-check.ts');
  const binary = fast ? nativeTool(worker, 'siso-fast-gates') : undefined;
  const extended = residency || sql || doctor || evict || healer || sandbox || curator || costs || fast || lint || mutation
    || app || action || config.gates.evidence || recycle;
  let signer: ReturnType<typeof evidence> | undefined;
  const rows: { test: string; exitCode: number; outputSha256: string }[] = [];
  const record = (name: string, result: { ok: boolean }, log = JSON.stringify(result)) => {
    rows.push({ test: name, exitCode: result.ok ? 0 : 1, outputSha256: sha256(log) });
    out(JSON.stringify({ stage: name, ...result }) + '\n');
    if (result.ok) return;
    err('FAIL ' + name + '\n');
    const digest = digestLog(log, { stage: name, root: repo, exitCode: 1 });
    out(JSON.stringify(digest) + '\n');
    err(formatDigest(digest));
    if (env['GITHUB_STEP_SUMMARY']) appendFileSync(env['GITHUB_STEP_SUMMARY'], '```\n' + formatDigest(digest).replaceAll('```', "'''") + '```\n');
  };
  let stage = 'evidence-ledger';
  const finish = () => {
    stage = 'evidence-ledger';
    signer?.checkInputs();
    const sealed = signer?.seal('ledger', rows);
    const ok = sealed?.verified.ok ?? rows.every(row => row.exitCode === 0);
    out(JSON.stringify({ schema: 'siso.ci-clock/1', clock, ok, engine: binary ? 'rust' : 'ts', evidence: sealed?.receipt }) + '\n');
    if (ok && publish) {
      mkdirSync(join(repo, '.out', 'ci'), { recursive: true });
      writeFileSync(join(repo, '.out', 'ci', 'passport-slots.json'), JSON.stringify(passportSlots(rows, fast?.includes('secrets') === true)));
      if (env['GITHUB_OUTPUT']) appendFileSync(env['GITHUB_OUTPUT'], 'publish=true\n');
    }
    return ok ? 0 : 1;
  };
  if (config.runner.pgPoolMode === 'off') out(JSON.stringify({ stage: 'pg-pool', status: 'skipped', reason: 'off' }) + '\n');
  try {
    if (extended) signer = evidence(repo, clock, childEnv, nativeTool(worker, 'siso-fast-cas'));
    if (residency) {
      stage = 'residency';
      const result = checkResidency(residency, repo, env, childEnv, config.runner.runsOn);
      record(stage, result, result.findings.map(({ rule, name }) => `FAIL ${rule}: ${name}`).join('\n') || JSON.stringify(result));
      if (!result.ok) return finish();
    }
    if (doctor) {
      stage = 'doctor';
      const result = preflight(worker, doctor);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (evict) {
      stage = 'warm-evict';
      const result = warmBudget(evict, env, publish);
      record(stage, result);
      if (!result.ok) return finish();
    }
    stage = 'wiring-gate';
    if (clock !== 'edit' && wiring) {
      const receipt = audit(inputFile(repo, wiring));
      record(stage, receipt);
      if (!receipt.ok) return finish();
    }
    stage = 'speed-audit';
    const baseline = clock !== 'edit' && compare ? readBaseline(repo, compare) : undefined;
    if (healer) {
      stage = 'healer';
      const result = checkHealing(repo, healer);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (sandbox) {
      stage = 'sandbox';
      const result = checkSandbox(worker, sandbox, env);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (curator) {
      stage = 'curator-gate';
      const result = await flywheel(repo, kit, childEnv, 'curator-gate', [curator.base, curator.head, curator.item]);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (costs) {
      stage = 'cost-ledger';
      const result = await flywheel(repo, kit, childEnv, 'cost-ledger', [costs]);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (fast) {
      stage = 'fast-gates';
      const result = await structural(worker, binary, fast);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (sql) {
      stage = 'sql-safety';
      const { result, log } = checkSql(worker, sql);
      record(stage, result, log || JSON.stringify(result));
      if (!result.ok) return finish();
    }
    if (lint) {
      stage = 'narrowTsgolint';
      const result = lintRoots(worker, lint);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (mutation) {
      stage = 'mutation-gate';
      const result = mutate(repo, mutation, cache, publish);
      record(stage, result);
      if (!result.ok) return finish();
    }
    if (app) {
      stage = 'app-checks';
      const result = await runWorker(repo, childEnv, [script, '--app-checks', inputFile(repo, app)]);
      const parsed = parseStrictJson(result.stdout);
      const held = parsed.ok && Array.isArray(parsed.value) && parsed.value.length > 0
        && parsed.value.every(row => isRecord(row) && row['status'] === 'held');
      const summary = { ok: result.ok && held, checks: parsed.ok && Array.isArray(parsed.value) ? parsed.value.length : 0 };
      record(stage, summary, result.stdout);
      if (!result.ok || !held) return finish();
    }
    stage = 'evidence-ledger';
    const before = signer?.seal('inputs', rows.length ? rows : [{ test: 'inputs', exitCode: 0, outputSha256: signer.inputsSha256 }]);
    const command = [script, '--config-path=' + path, '--only=' + checks.join(','), ...(baseline ? ['--no-cache'] : [])];
    stage = recycle ? 'pg-pool' : 'static';
    // The other checks first: they are quick, and a red one makes the tests pointless.
    const work = async (extra: NodeJS.ProcessEnv) => {
      const ran = checks.length ? await runWorker(repo, extra, command) : undefined;
      if (!lane || ran?.ok === false) return { check: ran, tests: undefined };
      // A trunk run proves the commit, so it takes no kept verdict.
      return { check: ran, tests: await runTestLane(lane, { repo, env: extra, shard, sisoTest: sisoTestOf(kit), cached: clock !== 'trunk' && !baseline }) };
    };
    const { check, tests } = recycle ? await withPool(env, async socket => {
      record('pg-pool', { ok: true });
      return work({ ...childEnv, SISO_PG_POOL_SOCK: socket });
    }) : await work(childEnv);
    if (check?.ok) { out(check.stdout); err(check.stderr); }
    else if (check) showOutput(repo, `${clock}-static`, check.stdout + check.stderr, env, out);
    if (check) record('static', { ok: check.ok }, check.stdout + '\n' + check.stderr);
    if (tests) {
      const { log, ...result } = tests;
      if (!result.ok) showOutput(repo, `${clock}-tests`, log + '\n', env, out);
      record('tests', result, log);
    }
    stage = 'evidence-ledger';
    if (before && !before.replay().ok) throw new Error('input ledger rejected');
    if (before) out(JSON.stringify({ stage, ok: true, digest: before.receipt.digest }) + '\n');
    if (check?.ok === false || tests?.ok === false) return finish();
    if (baseline) {
      stage = 'speed-audit';
      const timings = [check?.stdout ?? '', ...(lane && tests ? [`PASS ${lane.check} ${String(tests.ms)} ms`] : [])].join('\n');
      const ok = compareSpeed(repo, baseline, timings) === 0;
      record(stage, { ok }, timings);
      if (!ok) return finish();
    }
    if (action && signer) {
      stage = 'evidence-ledger';
      const { verified } = signer.seal('observations', rows);
      stage = 'action-verification';
      record(stage, verifyActions(repo, clock, action, verified.rows, signer.inputsSha256, signer.issuedAtMs));
    }
    stage = 'evidence-ledger';
    return finish();
  } catch (error) {
    err('FAIL ' + stage + ': ' + (error instanceof Error ? error.message : 'execution failed') + '\n');
    return 2;
  }
}
