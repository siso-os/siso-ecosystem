import { spawnSync } from 'node:child_process';
import { sign, verify, type KeyObject } from 'node:crypto';
import { isRecord, parseJson, sha256 } from '../../contract/contract.api.ts';

export interface InventoryCommand {
  readonly executable: string;
  /** Arguments before --list. Include the separator when running via a build tool. */
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly format: 'lines' | 'libtest';
  readonly timeoutMs?: number;
}

function inventory(names: readonly string[]): string[] {
  const unique = new Set(names);
  if (!names.length || unique.size !== names.length || names.some(name => !name || name !== name.trim() || /[\r\n]/.test(name))) {
    throw new Error('Invalid test inventory');
  }
  return names.toSorted();
}

function parity(expected: readonly string[], actual: readonly string[]): string[] {
  const locked = inventory(expected);
  const listed = inventory(actual);
  if (locked.length !== listed.length || locked.some((name, i) => name !== listed[i])) throw new Error('Test inventory mismatch');
  return locked;
}

/** Discover without executing tests. Accept only successful, complete discovery with exactly the locked names. */
export function verifyInventory(expected: readonly string[], command: InventoryCommand): readonly string[] {
  const flags = command.format === 'libtest' ? ['--list', '--format', 'terse'] : ['--list'];
  const timeout = command.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new Error('Invalid inventory timeout');
  const run = spawnSync(command.executable, [...(command.args ?? []), ...flags], {
    cwd: command.cwd, encoding: 'utf8', timeout, killSignal: 'SIGKILL', env: { ...process.env, TZ: 'UTC' },
  });
  if (run.error || run.signal || run.status !== 0) throw new Error('Test discovery failed');
  const lines = run.stdout.split(/\r?\n/).filter(line => line !== '');
  const names = lines.map(line => {
    if (command.format === 'lines') return line;
    const id = /^(.+): test$/.exec(line)?.[1];
    if (!id) throw new Error('Malformed test listing');
    return id;
  });
  return parity(expected, names);
}

export interface EvidencePlan {
  /** Fresh run identifier and digest of the inputs the verifier expects. */
  readonly runId: string;
  readonly inputsSha256: string;
  readonly tests: readonly string[];
}

export interface Observation {
  readonly test: string;
  readonly exitCode: number;
  readonly outputSha256: string;
}

const digest = /^[a-f0-9]{64}$/;
function observation(value: unknown): Observation {
  if (!isRecord(value)) throw new Error('Invalid observation');
  const { test, exitCode, outputSha256 } = value;
  if (typeof test !== 'string' || typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255 ||
      typeof outputSha256 !== 'string' || !digest.test(outputSha256)) throw new Error('Invalid observation');
  return { test, exitCode, outputSha256 };
}

// Fixed field order gives signing and replay identical bytes even when the caller constructs rows in a different order.
function ledger(plan: EvidencePlan, rows: readonly Observation[]) {
  if (!plan.runId.trim() || !digest.test(plan.inputsSha256)) throw new Error('Invalid evidence plan');
  const tests = parity(plan.tests, rows.map(row => row.test));
  const schema = 'test-evidence/1';
  const planHash = sha256(JSON.stringify([schema, plan.runId, plan.inputsSha256, tests]));
  let head = planHash;
  const events = rows.map((row, index) => {
    const event = { index, previous: head, ...row };
    head = sha256(JSON.stringify(event));
    return event;
  });
  const manifest = { schema, planHash, count: events.length, head };
  return { manifest, events };
}

/** The parent signs observations with its own Ed25519 key. The ledger contains no key material or test output. */
export function signEvidence(plan: EvidencePlan, rows: readonly Observation[], privateKey: KeyObject): string {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 signing key');
  const payload = ledger(plan, rows.map(observation));
  const signature = sign(null, Buffer.from(JSON.stringify(payload.manifest)), privateKey).toString('base64');
  return JSON.stringify({ ...payload, signature });
}

/** Replay against a separately trusted public key and plan. Invalid evidence throws. An authentic failure returns ok=false. */
export function verifyEvidence(text: string, plan: EvidencePlan, publicKey: KeyObject): { readonly ok: boolean; readonly rows: readonly Observation[] } {
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected a trusted Ed25519 public key');
  const data = parseJson(text);
  if (!isRecord(data) || !Array.isArray(data['events']) || typeof data['signature'] !== 'string') throw new Error('Malformed evidence');
  const rows = data['events'].map(observation);
  const payload = ledger(plan, rows);
  const signature = data['signature'];
  if (text !== JSON.stringify({ ...payload, signature })) throw new Error('Evidence chain or plan mismatch');
  const bytes = Buffer.from(signature, 'base64');
  if (bytes.length !== 64 || bytes.toString('base64') !== signature || !verify(null, Buffer.from(JSON.stringify(payload.manifest)), publicKey, bytes)) {
    throw new Error('Invalid evidence signature');
  }
  return { ok: rows.every(row => row.exitCode === 0), rows };
}
