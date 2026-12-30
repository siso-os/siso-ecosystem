// Unified SISO CI command router (`siso ci <verb>` and `node .agents/siso-kit.ts ci <verb>`).
import { spawnSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { field, readJsonFile } from '../contract/contract.api.ts';
import { manifestMain } from './manifest.api.ts';
import { prBenchMain } from './pr-bench.ts';
import { benchMatrixMain, speedAuditMain } from '../bench/index.ts';
import { runFleetTrain } from '../fleet/index.ts';
import { ciPhysicsFindings, evaluateLedgerFile, formatV2Finding } from '../gates/index.ts';
import { ciSupplyMain } from '../teeth/index.ts';
import { CI_SIGNER_SCHEMA, keygenCiSigner, proofStoreStatus, readCiSigner, verifyProofEnvelope } from './proof-store.ts';
import { doctorCli } from './ci-fast-config.ts';
import { parallelMain } from './fast-gate.ts';
import { barrelsMain } from './wildcard-barrel.ts';
import { migrationsMain } from './migration-guard.ts';
import { landMain } from './land.ts';
import { earlyRedMain } from './early-red.ts';
import { staticCacheMain } from './static-cache.ts';
import { scheduleMain } from './schedule.ts';
import { fastEnvMain } from './fast-env.ts';
import { initMain } from './init.ts';
import { laneGateMain } from './lane-gate.ts';
import { shardMain } from './shard-cli.ts';
import { digestMain } from './verify-digest.ts';
import { warmEvictMain } from './warm-evict.ts';

export const CI_VERBS = ['physics', 'supply', 'audit', 'proof', 'status', 'check', 'test', 'mutants', 'train',
  'pr-bench', 'matrix', 'bench', 'hygiene', 'preflight', 'local', 'prove-trunk', 'verify',
  'doctor', 'parallel', 'early-red', 'barrels', 'migrations', 'land', 'static-cache', 'schedule', 'warm-evict', 'run',
  'init', 'lane-gate', 'digest', 'fast-env', 'shard', 'reason', 'lessons'] as const;
export type CiVerb = (typeof CI_VERBS)[number];

export interface CiCliOptions {
  readonly repo?: string;
  readonly kitRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (s: string) => void;
  readonly stderr?: (s: string) => void;
}

const DEFAULT_KIT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const USAGE = `usage: siso ci <${CI_VERBS.join('|')}> [args...]\n`;

function flagVal(args: readonly string[], flag: string): string {
  const i = args.indexOf(flag);
  return i >= 0 ? (args[i + 1] ?? '') : '';
}

function runKitBin(kitRoot: string, relScript: string, args: readonly string[], env: NodeJS.ProcessEnv): number {
  const script = join(kitRoot, relScript);
  if (!existsSync(script)) return 2;
  const r = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', env: { ...env, TZ: 'UTC' }, timeout: 900_000 });
  return r.status ?? 1;
}

function handleProof(rest: readonly string[], env: NodeJS.ProcessEnv, out: (s: string) => void, err: (s: string) => void): number {
  const [sub, ...args] = rest;
  if (sub === 'status') {
    out(`${JSON.stringify(proofStoreStatus(env))}\n`);
    return 0;
  }
  if (sub === 'keygen') {
    const kid = flagVal(args, '--kid') || 'ci-1';
    const outDir = flagVal(args, '--out');
    const pair = keygenCiSigner(kid);
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'ci-signer.json'), pair.signerJson, 'utf8');
      writeFileSync(join(outDir, 'ci-signing-key.pem'), pair.privatePem, { encoding: 'utf8', mode: 0o600 });
      out(`wrote ${join(outDir, 'ci-signer.json')} (kid=${pair.kid})\n`);
    } else {
      out(pair.signerJson);
    }
    return 0;
  }
  if (sub === 'verify') {
    const file = args[0] ?? '', expectedKey = flagVal(args, '--key'), signerFile = flagVal(args, '--signer');
    const signer = readCiSigner(signerFile);
    if (!existsSync(file) || !expectedKey || !signer) {
      err('usage: siso ci proof verify <envelope.json> --key <64-hex> --signer <ci-signer.json>\n');
      return 2;
    }
    const res = verifyProofEnvelope(readFileSync(file).toString('utf8'), expectedKey, signer.publicKey, signer.kid);
    out(`${JSON.stringify(res.ok ? { ok: true, kid: res.envelope.kid, trunkSha: res.envelope.trunkSha } : res)}\n`);
    return res.ok ? 0 : 1;
  }
  if (sub === 'signer') {
    const keyFile = flagVal(args, '--key'), outDir = flagVal(args, '--out'), kid = flagVal(args, '--kid') || 'ci-1';
    if (!existsSync(keyFile) || !outDir) { err('usage: siso ci proof signer --key FILE --out DIR [--kid ID]\n'); return 2; }
    const publicKey = createPublicKey(readFileSync(keyFile));
    if (publicKey.asymmetricKeyType !== 'ed25519') { err('the signing key is not Ed25519\n'); return 2; }
    mkdirSync(outDir, { recursive: true });
    const der = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    writeFileSync(join(outDir, 'signer.json'), JSON.stringify({ schema: CI_SIGNER_SCHEMA, alg: 'ed25519', kid, publicKey: der }) + '\n');
    writeFileSync(join(outDir, 'passport.pub'), publicKey.export({ format: 'pem', type: 'spki' }));
    return 0;
  }
  err('usage: siso ci proof <status|keygen|signer|verify> [args...]\n');
  return 2;
}

function hygiene(rest: readonly string[], base: string, out: (s: string) => void): number {
  const { values } = parseArgs({ args: [...rest], options: {
    repo: { type: 'string', default: base }, ledger: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const usage = 'usage: siso ci hygiene --ledger FILE [--repo DIR]\n';
  if (values.help) { out(usage); return 0; }
  if (!values.ledger) throw new Error(usage.trim());
  const file = join(values.repo, 'rules.json');
  const registry = existsSync(file) ? readJsonFile(file) : { rules: [] };
  const rules = field(registry, 'rules');
  if (!Array.isArray(rules)) throw new Error('invalid rules.json');
  const ids = rules.map((r: unknown) => {
    const id = field(r, 'id');
    if (typeof id !== 'string') throw new Error('missing rule id');
    return id;
  });
  out(JSON.stringify(evaluateLedgerFile(ids, resolve(values.repo, values.ledger), Date.now())) + '\n');
  return 0;
}

/** Dispatch unified SISO CI commands over Bedrock's composed engines. */
export async function ciMain(argv: readonly string[], opts: CiCliOptions = {}): Promise<number> {
  const out = opts.stdout ?? ((s: string) => { process.stdout.write(s); });
  const err = opts.stderr ?? ((s: string) => { process.stderr.write(s); });
  const env = opts.env ?? process.env;
  const repo = resolve(opts.repo ?? process.cwd());
  const kitRoot = resolve(opts.kitRoot ?? DEFAULT_KIT);
  const [verb, ...rest] = argv;
  if (!verb || verb === '--help' || verb === '-h') {
    out(USAGE);
    return verb ? 0 : 2;
  }
  if (verb === 'local') return (await import('./local.ts')).localMain(rest, repo, out, err);
  if (verb === 'doctor') return doctorCli(rest, repo, out, err);
  if (verb === 'parallel') return parallelMain(rest, repo, out);
  if (verb === 'early-red') return earlyRedMain(rest, repo, out, err);
  if (verb === 'barrels') return barrelsMain(rest, repo, out, err);
  if (verb === 'migrations') return migrationsMain(rest, repo, out);
  if (verb === 'land') return landMain(rest, repo, out, err);
  if (verb === 'static-cache') return staticCacheMain(rest, repo, out, err);
  if (verb === 'schedule') return scheduleMain(rest, repo, out, err);
  if (verb === 'warm-evict') return warmEvictMain(rest, repo, out, err);
  if (verb === 'pr-bench') return prBenchMain(rest, repo, out, err);
  if (verb === 'preflight') return runKitBin(kitRoot, 'bin/siso-ci-preflight.ts', rest, env);
  if (verb === 'bench') return runKitBin(kitRoot, 'bin/siso-bench.ts', rest, env);
  try {
    if (verb === 'run') return await (await import('./ci-fast.ts')).ciFastMain(rest, repo, kitRoot, env, out, err);
    if (verb === 'prove-trunk' || verb === 'verify') return await manifestMain(verb, rest, repo, env, out);
    if (verb === 'matrix') return benchMatrixMain(['--repo', repo, ...rest]);
    if (verb === 'hygiene') return hygiene(rest, repo, out);
    if (verb === 'init') return initMain(rest, repo, kitRoot, out, err);
    if (verb === 'lane-gate') return laneGateMain(rest, repo, env, out);
    if (verb === 'digest') return digestMain(rest, repo, out);
    if (verb === 'fast-env') return await fastEnvMain(rest, repo, env, out);
    if (verb === 'shard') return shardMain(rest, out);
    if (verb === 'reason') return (await import('./first-principles.ts')).reasonMain(rest, repo, env, out);
    if (verb === 'lessons') return await (await import('./lessons.ts')).lessonsMain(rest, repo, out);
  } catch (e) {
    err(`${verb}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  if (verb === 'physics') {
    const target = resolve(rest[0] && !rest[0].startsWith('-') ? rest[0] : repo);
    const findings = ciPhysicsFindings(target);
    for (const f of findings) out(`${formatV2Finding(f)}\n`);
    if (findings.length === 0) out(`CI PHYSICS PASS (${target})\n`);
    return findings.length === 0 ? 0 : 1;
  }
  if (verb === 'status') {
    const target = resolve(rest[0] && !rest[0].startsWith('-') ? rest[0] : repo);
    const findings = ciPhysicsFindings(target);
    const payload = { schema: 'siso.ci-status/1', repo: target, physicsFindings: findings.length, proofStore: proofStoreStatus(env) };
    out(`${JSON.stringify(payload)}\n`);
    return findings.length === 0 ? 0 : 1;
  }
  if (verb === 'proof') return handleProof(rest, env, out, err);
  if (verb === 'supply') return ciSupplyMain(rest.length ? rest : ['--repo', repo]);
  if (verb === 'audit') return speedAuditMain(rest, repo);
  if (verb === 'check') return runKitBin(kitRoot, 'bin/siso-check.ts', rest, env);
  if (verb === 'test') return runKitBin(kitRoot, 'bin/siso-test.ts', rest, env);
  if (verb === 'mutants') return runKitBin(kitRoot, 'bin/siso-diff-mutants.ts', rest, env);
  if (verb === 'train') {
    const mainBranch = flagVal(rest, '--base') || 'main';
    const leafWorktrees = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--base').map((p) => resolve(p));
    if (leafWorktrees.length === 0) { err('usage: siso ci train [--base main] <leaf-worktree...>\n'); return 2; }
    const verify = async (dir: string) => ({ ok: runKitBin(kitRoot, 'bin/siso-check.ts', ['--repo', dir], env) === 0 });
    const res = await runFleetTrain({ repoRoot: repo, mainBranch, leafWorktrees, verify });
    out(`${JSON.stringify(res)}\n`);
    return res.ok ? 0 : 1;
  }
  err(`siso ci: unknown verb "${verb}"\n${USAGE}`);
  return 2;
}
