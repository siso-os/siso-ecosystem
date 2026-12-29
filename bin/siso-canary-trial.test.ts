import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { field, isRecord, parseJson, validateOutcomeReceipt } from '../packages/contract/contract.api.ts';
import { runConsumerContractTrial } from './siso-canary-trial.ts';

const ROOT = resolve(import.meta.dirname, '..');

function runSiso(args: readonly string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' };
  delete env['SISO_CANARY_MANIFEST'];
  return spawnSync(process.execPath, [join(ROOT, 'bin/siso.ts'), 'canary-trial', ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
}

test('runConsumerContractTrial passes on healthy Bedrock exports and refuses a planted contract break', () => {
  const healthy = runConsumerContractTrial({ plantedBreak: false });
  assert.equal(healthy.verdict, 'pass', healthy.error ?? healthy.stdoutTail);
  assert.equal(healthy.exit, 0);
  assert.match(healthy.stdoutTail, /8\/8 exports verified/);

  const planted = runConsumerContractTrial({ plantedBreak: true });
  assert.equal(planted.verdict, 'refused');
  assert.notEqual(planted.exit, 0);
  assert.match(planted.error ?? '', /REFUSE/);
});

test('siso canary-trial runs default consumer fixture + contract probe and emits a valid outcome receipt', () => {
  const res = runSiso([]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const body = parseJson(res.stdout);
  assert.ok(isRecord(body));
  assert.equal(body['verdict'], 'pass');
  const results = body['results'];
  assert.ok(Array.isArray(results) && results.length >= 2);
  assert.ok(results.some((r) => field(r, 'consumer') === 'sample-app' && field(r, 'verdict') === 'pass'));
  assert.ok(results.some((r) => field(r, 'consumer') === 'consumer-contracts' && field(r, 'verdict') === 'pass'));
  const checked = validateOutcomeReceipt(body['receipt']);
  assert.equal(checked.ok, true);
  assert.equal(typeof body['receiptLine'], 'string');
});

test('siso canary-trial --self-test-planted-break proves planted contract break exits non-zero (REFUSE)', () => {
  const res = runSiso(['--self-test-planted-break']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const body = parseJson(res.stdout);
  assert.ok(isRecord(body));
  assert.equal(body['mode'], 'self-test-planted-break');
  assert.equal(body['verdict'], 'pass');
  assert.equal(body['plantedBreakCaught'], true);
  assert.equal(body['plantedVerdict'], 'refused');
  assert.notEqual(body['plantedExit'], 0);
  assert.match(String(body['plantedError']), /REFUSE/);
  const checked = validateOutcomeReceipt(body['receipt']);
  assert.equal(checked.ok, true);
});
