import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { field, isRecord, parseJson, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { treeKey } from '../testloop/index.ts';
import { actionVerification } from '../teeth/index.ts';
import { RECOVERY_OBJECTS, type EvidenceFamily, type RecoveryManifest, type WriteChecks, type WriteRequest } from '../teeth/action-verification/index.ts';
import { signEvidence, verifyEvidence, type Observation } from '../truth/evidence-ledger/index.ts';
import { inputFile, type Clock, type loadCiFastConfig } from './ci-fast-config.ts';

type Action = NonNullable<ReturnType<typeof loadCiFastConfig>['gates']['action']>;

function read(repo: string, path: string) {
  const parsed = parseStrictJson(readFileSync(inputFile(repo, path), 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value)) throw new Error('invalid action-verification document');
  return parsed.value;
}

// These guards establish the input shapes. The contracts decide whether the values are admissible.
function recovery(value: Record<string, unknown>): value is Record<string, unknown> & RecoveryManifest {
  const { windows, stateFence, rollback, healthProbe } = value;
  return typeof value['maxRecoverySeconds'] === 'number' && typeof value['supportSeconds'] === 'number'
    && typeof value['runtimeOwner'] === 'string' && isRecord(windows) && isRecord(stateFence)
    && RECOVERY_OBJECTS.every(name => typeof windows[name] === 'number')
    && typeof stateFence['boundary'] === 'string' && Array.isArray(stateFence['writers']) && stateFence['writers'].every(id => typeof id === 'string')
    && isRecord(rollback) && typeof rollback['action'] === 'string' && typeof rollback['receiptId'] === 'string'
    && typeof rollback['verified'] === 'boolean' && typeof rollback['durationSeconds'] === 'number'
    && isRecord(healthProbe) && typeof healthProbe['id'] === 'string' && typeof healthProbe['timeoutSeconds'] === 'number';
}

function write(value: Record<string, unknown>): value is Record<string, unknown> & { request: WriteRequest; checks: WriteChecks } {
  const { request, checks } = value;
  return isRecord(request) && isRecord(checks)
    && ['accountId', 'operation', 'intentId', 'idempotencyKey', 'payload', 'payloadHash'].every(k => typeof request[k] === 'string')
    && (request['channel'] === 'outbox' || request['channel'] === 'external')
    && (request['mode'] === 'write' || request['mode'] === 'preview_only')
    && typeof checks['authorized'] === 'boolean' && typeof checks['rateAllowed'] === 'boolean' && Array.isArray(checks['pins'])
    && checks['pins'].every(pin => isRecord(pin) && typeof pin['key'] === 'string' && typeof pin['payloadHash'] === 'string'
      && (pin['status'] === 'PASS' || pin['status'] === 'VOID') && typeof pin['mutationApplied'] === 'boolean'
      && typeof pin['triggeredCheck'] === 'string');
}

const families = new Map<string, EvidenceFamily>([
  ['static', 'static'], ['mutation-gate', 'mutation'], ['speed-audit', 'perf'], ['app-checks', 'runtime'],
]);

export function actions(repo: string, clock: Clock, plan: Action, rows: readonly Observation[], artifactHash: string, issuedAtMs: number) {
  const { solveVerification, admitEvidence, verifyRecovery, verifyWrite } = actionVerification;
  const verdicts = rows.map(row => ({
    gateId: row.test, status: row.exitCode === 0 ? 'PASS' as const : 'FAIL' as const,
    verified: true, receiptId: sha256(JSON.stringify(row)),
  }));
  const rules = plan.required.map(id => ({ id, gateId: id, test: (gate: { receiptId: string }) => /^[a-f0-9]{64}$/.test(gate.receiptId) }));
  const required = plan.required.flatMap(id => families.get(id) ?? []);
  const nowMs = Date.now();
  const subject = { artifactHash, environment: clock, tier: 1 as const };
  const receipts = verdicts.flatMap(gate => {
    const family = families.get(gate.gateId);
    return family ? [{ ...subject, family, receiptId: gate.receiptId, verified: true, mock: false,
      passed: gate.status === 'PASS', issuedAtMs, expiresAtMs: issuedAtMs + 900_000 }] : [];
  });
  const proofs = [solveVerification(rules, { verdicts }), admitEvidence({ ...subject, nowMs, requiredByTier: { 1: required } }, receipts)];
  if (plan.recovery) {
    const manifest = read(repo, plan.recovery);
    if (!recovery(manifest)) throw new Error('invalid recovery manifest');
    proofs.push(verifyRecovery(manifest, plan.limitSeconds));
  }
  if (plan.write) {
    const input = read(repo, plan.write);
    if (!write(input)) throw new Error('invalid write document');
    proofs.push(verifyWrite(input.request, input.checks));
  }
  return { ok: proofs.every(proof => proof.verdict === 'ACCEPT'), failures: proofs.flatMap(proof => proof.failingInvariantIds) };
}

function store(binary: string, env: NodeJS.ProcessEnv, dir: string, file: string, digest: string) {
  for (const [op, arg] of [['put', file], ['verify', digest]] as const) {
    const run = spawnSync(binary, [op, arg, '--cas-dir', dir], { env, encoding: 'utf8', timeout: 30_000 });
    if (run.error || run.status !== 0) throw new Error('fast-cas ' + op + ' failed');
    const result = parseJson(run.stdout);
    if (field(result, 'ok') !== true || field(result, 'digest') !== digest) throw new Error('fast-cas digest mismatch');
  }
}

// Ephemeral, per-clock keys stay in the parent. Keep the plan and public key separate from the mutable ledger.
export function evidence(repo: string, clock: Clock, env: NodeJS.ProcessEnv, cas: string | undefined) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const issuedAtMs = Date.now();
  const runId = randomUUID();
  const fingerprint = () => sha256(JSON.stringify([clock, treeKey(repo, null).content]));
  const inputsSha256 = fingerprint();
  const checkInputs = () => {
    if (inputsSha256 !== fingerprint()) throw new Error('checkout changed during verification');
  };
  const dir = join(repo, '.out', 'ci', 'receipts', runId);
  mkdirSync(dir, { recursive: true });
  const seal = (name: string, rows: readonly Observation[]) => {
    const plan = { runId, inputsSha256, tests: rows.map(row => row.test) };
    const file = join(dir, name + '.json');
    const signed = signEvidence(plan, rows, privateKey);
    writeFileSync(file, signed, { flag: 'wx' });
    const digest = sha256(signed);
    const replay = () => verifyEvidence(readFileSync(file, 'utf8'), plan, publicKey);
    if (cas) store(cas, env, dir, file, digest);
    const verified = replay();
    const receipt = { plan, file: relative(repo, file), digest, cas: cas ? 'rust' : 'ts', ledger: parseJson(signed),
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
    return { receipt, verified, replay };
  };
  return { inputsSha256, issuedAtMs, seal, checkInputs };
}
