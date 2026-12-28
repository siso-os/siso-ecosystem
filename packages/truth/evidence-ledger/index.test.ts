import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { field, parseJson, sha256 } from '../../contract/contract.api.ts';
import { signEvidence, verifyEvidence, verifyInventory, type EvidencePlan, type InventoryCommand } from './index.ts';

const plan: EvidencePlan = { runId: 'trial-1', inputsSha256: sha256('source'), tests: ['suite::left', 'suite::right'] };
const rows = plan.tests.map(testName => ({ test: testName, exitCode: 0, outputSha256: sha256(testName) }));

test('a flipped signature byte or a different signer is rejected even with a valid chain', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const text = signEvidence(plan, rows, privateKey);
  assert.deepEqual(verifyEvidence(text, plan, publicKey), { ok: true, rows });
  const signature = field(parseJson(text), 'signature');
  assert.ok(typeof signature === 'string');
  const bytes = Buffer.from(signature, 'base64');
  bytes.writeUInt8(bytes.readUInt8(0) ^ 1, 0);
  const changed = text.replace(signature, bytes.toString('base64'));
  assert.notEqual(changed, text);
  assert.throws(() => verifyEvidence(changed, plan, publicKey), /signature/);
  assert.throws(() => verifyEvidence(text, plan, generateKeyPairSync('ed25519').publicKey), /signature/);
  assert.throws(() => verifyEvidence(text, plan, generateKeyPairSync('ed448').publicKey), /Ed25519/);
});

test('replay binds every observation, the run, the expected inputs and the complete inventory', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const text = signEvidence(plan, rows, privateKey);
  const replay = (value: string, expected = plan) => verifyEvidence(value, expected, publicKey);
  assert.throws(() => replay(text.replace('"exitCode":0', '"exitCode":1')), /chain/);
  assert.throws(() => replay(text.replace('"index":0', '"index":1')), /chain/);
  assert.throws(() => replay(text.replace('"count":2', '"count":1')), /chain/);
  assert.throws(() => replay(text, { ...plan, runId: 'trial-2' }), /plan/);
  assert.throws(() => replay(text, { ...plan, inputsSha256: sha256('changed') }), /plan/);
  assert.throws(() => replay(text, { ...plan, tests: ['suite::left'] }), /inventory/);
  assert.throws(() => signEvidence(plan, rows.slice(1), privateKey), /inventory/);
  assert.throws(() => signEvidence(plan, rows.concat(rows), privateKey), /inventory/);
  assert.throws(() => signEvidence(plan, rows.map(row => ({ ...row, exitCode: -1 })), privateKey), /observation/);
  const failed = rows.map(row => ({ ...row, exitCode: 1 }));
  assert.deepEqual(replay(signEvidence(plan, failed, privateKey)), { ok: false, rows: failed });
});

function discovery(listing: string, exitCode = 0): InventoryCommand {
  const program = [
    "import assert from 'node:assert/strict';",
    "assert.deepEqual(process.argv.slice(3), ['--list', '--format', 'terse']);",
    "assert.equal(process.env.TZ, 'UTC');",
    'process.stdout.write(process.argv[1]);',
    'process.exitCode = Number(process.argv[2]);',
  ].join('\n');
  return { executable: process.execPath, args: ['--input-type=module', '-e', program, '--', listing, String(exitCode)], format: 'libtest' };
}

test('real --list invocation locks exact membership including missing, extra and duplicate tests', () => {
  const left = 'suite::left: test\n';
  const right = 'suite::right: test\n';
  const extra = 'suite::extra: test\n';
  const check = (text: string, code = 0) => verifyInventory(plan.tests, discovery(text, code));
  assert.deepEqual(check(right + left), plan.tests);
  assert.throws(() => check(left), /inventory mismatch/);
  assert.throws(() => check(left + right + extra), /inventory mismatch/);
  assert.throws(() => check(left + extra), /inventory mismatch/);
  assert.throws(() => check(left + right + right), /Invalid test inventory/);
  assert.throws(() => check(''), /Invalid test inventory/);
  assert.throws(() => check(left + right + 'unparsed'), /Malformed/);
  assert.throws(() => check(left + right, 1), /discovery failed/);
});

test('a simple line-based runner receives --list without shell expansion', () => {
  const program = "if (process.argv[1] !== '--list') process.exitCode = 2; process.stdout.write('a test\\r\\nb test\\r\\n');";
  const command = { executable: process.execPath, args: ['-e', program, '--'], format: 'lines' } as const;
  assert.deepEqual(verifyInventory(['b test', 'a test'], command), ['a test', 'b test']);
  assert.throws(() => verifyInventory(['a test', 'a test'], command), /Invalid test inventory/);
});
