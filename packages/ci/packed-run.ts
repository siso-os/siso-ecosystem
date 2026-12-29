// `siso-ci run` of the published package, which has no kit beside it. A contract with a gate that only the kit has is refused before
// any check starts. `--without` runs the rest, and the result then names what did not run: such a gate is never counted as green.
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { mapBounded, readBedrockCi } from '../contract/contract.api.ts';
import { loadCiFastConfig } from './ci-fast-config.ts';
import { checkDevice, defaultDoctorSpec, probeDevice, realDoctorDeps } from './doctor.ts';
import { workerEnv } from './engine.ts';
import { openFastEnv } from './fast-env.ts';
import { checkResidency } from './residency.ts';
import { parseShard, shardOfItems } from './shard-cli.ts';
import { runTestLane } from './test-lane.ts';
import { digestLog, formatDigest } from './verify-digest.ts';

type Config = ReturnType<typeof loadCiFastConfig>;
type Print = (text: string) => void;

/** What the contract calls each gate that only the whole kit can run. */
const KIT_GATES = {
  healer: 'healer', sandbox: 'sandbox', curator: 'curator-gate', costs: 'cost-ledger', wiring: 'wiring-gate', compare: 'speed-audit', fast: 'fast-gates',
  app: 'app-checks', sql: 'sql-safety', evict: 'warm-evict', lint: 'narrowTsgolint', mutation: 'mutation-gate', action: 'action-verification',
} as const satisfies Omit<Record<keyof Config['gates'], string>, 'doctor' | 'evidence'>;

/** The parts of a contract that need the whole kit. */
function beyondPackage({ gates, runner }: Config): string[] {
  const asked = new Set(Object.entries(gates).flatMap(([gate, plan]) => (plan === undefined ? [] : [gate])));
  const named = Object.entries(KIT_GATES).flatMap(([gate, name]) => (asked.has(gate) ? [name] : []));
  return [...named, ...(gates.evidence ? ['evidence-ledger'] : []), ...(runner.pgPoolMode === 'off' ? [] : ['pgPoolMode'])];
}

interface Ended { readonly name: string; readonly ok: boolean; readonly ms: number; readonly log: string }
function runCheck(name: string, [command = '', ...args]: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Ended> {
  const startedAt = performance.now();
  return new Promise(done => {
    let log = '';
    const end = (ok: boolean): void => { clearTimeout(timer); done({ name, ok, ms: Math.round(performance.now() - startedAt), log }); };
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { log += `\nFAIL ${name}: no end after 15 minutes\n`; child.kill('SIGKILL'); }, 900_000);
    const keep = (data: Buffer): void => { log = (log + data.toString('utf8')).slice(-8_000_000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.once('error', error => { log += `FAIL ${name}: ${error.message}\n`; end(false); });
    child.once('close', code => { end(code === 0); });
  });
}

export async function packedRunMain(args: readonly string[], repo: string, env: NodeJS.ProcessEnv, out: Print, err: Print): Promise<number> {
  const str = { type: 'string' } as const;
  const { values: v } = parseArgs({ args: [...args], options: {
    clock: str, 'config-path': { type: 'string', default: 'bedrock-ci.json' }, shard: str, without: str, help: { type: 'boolean', short: 'h' },
  } });
  const usage = 'usage: siso-ci run --clock edit|pr [--config-path bedrock-ci.json] [--shard i/N] [--without GATE,...]\n';
  if (v.help) { out(usage); return 0; }
  const { clock, 'config-path': path } = v;
  if (clock === 'trunk') throw new Error('the trunk clock saves and signs, which needs the whole kit: use the workflow that init writes');
  if (clock !== 'edit' && clock !== 'pr') throw new Error(usage.trim());
  const config = loadCiFastConfig(repo, path), beyond = beyondPackage(config);
  const notRun = v.without?.split(',') ?? [], left = beyond.filter(name => !notRun.includes(name)), wrong = notRun.filter(name => !beyond.includes(name));
  if (wrong.length) throw new Error(`--without takes only gates of this contract that need the whole kit, not ${wrong.join(', ')}`);
  if (left.length) throw new Error(`nothing ran: ${left.join(', ')} can only run with the whole kit. --without ${beyond.join(',')} runs the rest`);
  const { doctor } = config.gates, { residency, tests } = config;
  const shard = v.shard === undefined ? undefined : parseShard(v.shard);
  const lane = tests && config.clocks[clock].includes(tests.check) ? tests : undefined;
  const plain = config.clocks[clock].filter(name => name !== lane?.check), names = shard ? shardOfItems(plain, shard) : plain;
  if (!names.length && !lane) throw new Error('--shard has more machines than checks');
  const steps = readBedrockCi(repo, path)?.steps ?? [], stages: string[] = [], quick = openFastEnv(repo, env);
  const record = (stage: string, result: { readonly ok: boolean }, log = JSON.stringify(result)): boolean => {
    stages.push(stage);
    out(JSON.stringify({ stage, ...result }) + '\n');
    if (!result.ok) {
      const digest = digestLog(log, { stage, root: repo, exitCode: 1 });
      out(JSON.stringify(digest) + '\n');
      err(`FAIL ${stage}\n${formatDigest(digest)}`);
    }
    return result.ok;
  };
  const finish = (ok: boolean): number => {
    out(JSON.stringify({ schema: 'siso.ci-clock/1', clock, ok, engine: 'packed', stages, notRun }) + '\n');
    if (notRun.length) err(`NOT RUN ${notRun.join(', ')}: only the whole kit can\n`);
    return ok ? 0 : 1;
  };
  try {
    const childEnv = workerEnv(env, { ...quick.env, SISO_CI_CLOCK: clock, SISO_CI_PROOF_WRITE: '0' });
    if (residency) {
      const result = checkResidency(residency, repo, env, childEnv, config.runner.runsOn);
      if (!record('residency', result, result.findings.map(({ rule, name }) => `FAIL ${rule}: ${name}`).join('\n'))) return finish(false);
    }
    if (doctor) {
      const spec = defaultDoctorSpec({ ...doctor, paths: doctor.paths.map(file => join(repo, file)) });
      const { ok, missing } = checkDevice(spec, probeDevice(spec, realDoctorDeps(env)));
      const log = missing.map(({ component, detail }) => `FAIL ${component.replace(repo + '/', '')}: ${detail}`).join('\n');
      if (!record('doctor', { ok }, log)) return finish(false);
    }
    const slots = Math.max(1, Math.min(Number(childEnv['SISO_TEST_MAX_CONCURRENCY']) || availableParallelism(), names.length));
    const ended = await mapBounded(names, slots, name => runCheck(name, steps.find(step => step.name === name)?.cmd ?? [], repo, childEnv));
    for (const { name, ok, ms } of ended) out(`${ok ? 'PASS' : 'FAIL'} ${name} ${String(ms)} ms\n`);
    const red = ended.filter(({ ok }) => !ok);
    if (names.length && !record('static', { ok: !red.length }, red.map(({ name, log }) => `FAIL ${name}\n${log}`).join('\n'))) return finish(false);
    if (lane) {
      const { log, ...result } = await runTestLane(lane, { repo, env: childEnv, shard });
      // siso-test is part of the kit. Here Node's own runner takes the same files.
      if (!record('tests', { ...result, ...(lane.with === 'siso-test' ? { runner: 'node --test' } : {}) }, log)) return finish(false);
    }
    return finish(true);
  } finally { quick.close(); }
}
