// SPDX-License-Identifier: MIT
// Planted-bug tests for S2-09: write-only cold test-CAS guard and read-only conflict fail-closed semantics.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { childEnv, keygenCiSigner } from './index.ts';
import type { ProofStore } from './proof-store.ts';
import { runSuite, UsageError } from './suite.ts';
import type { SuiteOptions } from './suite.ts';

const CLI = join(import.meta.dirname, '..', '..', 'bin', 'siso-test.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-writeonly-cas-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function makeRepo(name: string, files: Readonly<Record<string, string>>): string {
  const root = join(tmp, name);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

function suiteOpts(root: string, over: Partial<SuiteOptions> = {}): SuiteOptions {
  return {
    root,
    mode: 'cached',
    isolation: 'none',
    concurrency: 2,
    changed: false,
    base: 'HEAD',
    timeoutMs: 60_000,
    trace: 'off',
    ...over,
  };
}

function receiptFiles(root: string): string[] {
  const dir = join(root, '.out', 'test-cache', 'entries');
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).toSorted() : [];
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [...args], { encoding: 'utf8', env }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
      done({ code, stdout, stderr });
    });
  });
}

test('writeOnly runs pre-warmed tests fresh without reading CAS, writes receipts, and next normal run gets 100% reuse', async () => {
  const counterFile = join(tmp, 'exec-counter.log');
  writeFileSync(counterFile, '');
  const root = makeRepo('warm-then-writeonly', {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test "test/*.test.ts"' } }),
    'test/alpha.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { appendFileSync } from 'node:fs';",
      "import { test } from 'node:test';",
      `test('alpha', () => { appendFileSync(${JSON.stringify(counterFile)}, 'alpha\\n'); assert.equal(1 + 1, 2); });`,
    ].join('\n') + '\n',
    'test/beta.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { appendFileSync } from 'node:fs';",
      "import { test } from 'node:test';",
      `test('beta', () => { appendFileSync(${JSON.stringify(counterFile)}, 'beta\\n'); assert.equal(2 + 2, 4); });`,
    ].join('\n') + '\n',
  });

  const executions = (): number => readFileSync(counterFile, 'utf8').split('\n').filter(Boolean).length;

  // 1. Pre-warm local cache.
  const first = await runSuite(suiteOpts(root));
  assert.equal(first.ok, true);
  assert.deepEqual([first.counts.ran, first.counts.cached, first.counts.pass], [2, 0, 2]);
  assert.equal(receiptFiles(root).length, 2);
  assert.equal(executions(), 2);

  // 2. Confirm normal run hits 100% cache without executing tests.
  const warm = await runSuite(suiteOpts(root));
  assert.equal(warm.ok, true);
  assert.deepEqual([warm.counts.ran, warm.counts.cached], [0, 2]);
  assert.equal(executions(), 2);

  // 3. writeOnly: true MUST bypass local cache, execute fresh, and write passing receipts.
  const fresh = await runSuite(suiteOpts(root, { writeOnly: true }));
  assert.equal(fresh.ok, true);
  assert.deepEqual([fresh.counts.ran, fresh.counts.cached, fresh.counts.pass], [2, 0, 2]);
  assert.equal(executions(), 4, 'writeOnly must physically re-execute pre-warmed tests');
  assert.ok(fresh.files.every((f) => f.stored), 'writeOnly must store passing receipts');
  assert.equal(receiptFiles(root).length, 2);

  // 4. Subsequent normal run reuses 100% of receipts written by writeOnly.
  const afterWriteOnly = await runSuite(suiteOpts(root));
  assert.equal(afterWriteOnly.ok, true);
  assert.deepEqual([afterWriteOnly.counts.ran, afterWriteOnly.counts.cached], [0, 2]);
  assert.equal(executions(), 4, 'subsequent normal run must reuse 100% of writeOnly receipts');

  // 5. With a signed ProofStore configured, writeOnly still makes 0 remote get/getManifest calls.
  let getCalls = 0;
  let getManifestCalls = 0;
  const spyStore: ProofStore = {
    get: async () => { getCalls++; return null; },
    put: async () => true,
    getManifest: async () => { getManifestCalls++; return null; },
    putManifest: async () => true,
  };
  const { signerJson } = keygenCiSigner('wo-test');
  const pubFile = join(tmp, 'signer.pub.json');
  writeFileSync(pubFile, signerJson);
  const prevPub = process.env['SISO_CI_SIGNER_PUB_FILE'];
  process.env['SISO_CI_SIGNER_PUB_FILE'] = pubFile;
  try {
    const remoteFresh = await runSuite(suiteOpts(root, { writeOnly: true, proofStore: spyStore, trunkSha: 'a'.repeat(40) }));
    assert.equal(remoteFresh.ok, true);
    assert.deepEqual([remoteFresh.counts.ran, remoteFresh.counts.cached, remoteFresh.counts.pass], [2, 0, 2]);
    assert.equal(executions(), 6);
    assert.equal(getCalls, 0, 'writeOnly must not call proofStore.get');
    assert.equal(getManifestCalls, 0, 'writeOnly must not call proofStore.getManifest');
    const remoteWarm = await runSuite(suiteOpts(root, { proofStore: spyStore, trunkSha: 'a'.repeat(40) }));
    assert.equal(remoteWarm.ok, true);
    assert.deepEqual([remoteWarm.counts.ran, remoteWarm.counts.cached], [0, 2]);
    assert.equal(executions(), 6);
  } finally {
    if (prevPub === undefined) delete process.env['SISO_CI_SIGNER_PUB_FILE'];
    else process.env['SISO_CI_SIGNER_PUB_FILE'] = prevPub;
  }
});

test('writeOnly writes 0 receipts on failing test and never publishes remote proofs', async () => {
  const root = makeRepo('failing-writeonly', {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test "test/*.test.ts"' } }),
    'test/broken.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('planted failure', () => { assert.equal(1, 2); });",
    ].join('\n') + '\n',
  });
  let putCalls = 0;
  let putManifestCalls = 0;
  const spyStore: ProofStore = {
    get: async () => null,
    put: async () => { putCalls++; return true; },
    getManifest: async () => null,
    putManifest: async () => { putManifestCalls++; return true; },
  };
  const red = await runSuite(suiteOpts(root, { writeOnly: true, proofStore: spyStore }));
  assert.equal(red.ok, false);
  assert.deepEqual([red.counts.ran, red.counts.pass, red.counts.fail], [1, 0, 1]);
  assert.equal(red.files[0]?.stored, false);
  assert.equal(receiptFiles(root).length, 0, 'failing test must write 0 local receipts');
  assert.equal(putCalls, 0, 'failing test must write 0 remote proofs');
  assert.equal(putManifestCalls, 0, 'failing test must write 0 remote manifests');
});

test('writeOnly combined with readOnly fails closed (throws UsageError and CLI exits 2)', async () => {
  const counterFile = join(tmp, 'conflict-counter.log');
  writeFileSync(counterFile, '');
  const root = makeRepo('conflict-repo', {
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test "test/*.test.ts"' } }),
    'test/ok.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { appendFileSync } from 'node:fs';",
      "import { test } from 'node:test';",
      `test('ok', () => { appendFileSync(${JSON.stringify(counterFile)}, 'ran\\n'); assert.equal(1, 1); });`,
    ].join('\n') + '\n',
  });

  await assert.rejects(
    runSuite(suiteOpts(root, { writeOnly: true, readOnly: true })),
    (err: unknown) => err instanceof UsageError && /conflicts with read-only/i.test(err.message),
    'writeOnly + readOnly must throw UsageError before running tests',
  );
  assert.equal(readFileSync(counterFile, 'utf8'), '', 'conflict must fail closed before executing any test');

  const env = childEnv({ ...process.env, SISO_TEST_CAS_WRITE_ONLY: '1', SISO_TEST_CAS_READ_ONLY: '1' });
  const cliRes = await runCli([CLI, '--repo', root, '--trace=off'], env);
  assert.equal(cliRes.code, 2, `expected exit 2 on write-only + read-only conflict, got ${cliRes.code}: ${cliRes.stderr}`);
  assert.match(cliRes.stderr, /conflicts with read-only/i);
  assert.equal(readFileSync(counterFile, 'utf8'), '', 'CLI conflict must not execute tests');

  // Verify readOnly alone never writes receipts on a cold miss.
  const ro = await runSuite(suiteOpts(root, { readOnly: true }));
  assert.equal(ro.ok, true);
  assert.equal(ro.files[0]?.stored, false);
  assert.equal(receiptFiles(root).length, 0, 'readOnly mode must write 0 local receipts');
});
