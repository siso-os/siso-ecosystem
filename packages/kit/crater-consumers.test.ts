// SPDX-License-Identifier: MIT
// Real end-to-end planted-break tests for Bedrock Crater external-consumer compatibility checks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../contract/contract.api.ts';
import {
  CRATER_MANIFEST_SCHEMA,
  CRATER_RECEIPT_SCHEMA,
  CraterInputError,
  classifyConsumer,
  parseCraterManifest,
  runConsumerManifestCrater,
  verifyCraterReceipt,
  type CraterManifest,
  type CraterReceipt,
} from './crater-consumers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(HERE, 'bin/siso-crater.ts');

function withTempWorkspace<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'kit-crater-e2e-'));
  return Promise.resolve()
    .then(() => fn(root))
    .finally(() => {
      rmSync(root, { recursive: true, force: true });
    });
}

function writeTargetPackage(dir: string, source: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo-sdk', type: 'module', version: '1.0.0' }));
  writeFileSync(join(dir, 'index.mjs'), source);
}

function writeConsumerProject(dir: string, testScript: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo-consumer', type: 'module' }));
  writeFileSync(join(dir, 'check.mjs'), testScript);
}

function runCliSubprocess(
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'UTC', ...extraEnv },
    timeout: 30_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

test('clean additive candidate change -> ALLOW (exit 0) with verified deterministic receipt', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const consumerDir = join(root, 'consumer-a');
    const manifestPath = join(root, 'crater.manifest.json');

    writeTargetPackage(baseDir, 'export function computeTotal(items) { return items.reduce((a, b) => a + b, 0); }\n');
    writeTargetPackage(
      candidateDir,
      'export function computeTotal(items) { return items.reduce((a, b) => a + b, 0); }\n' +
        'export function computeCount(items) { return items.length; }\n',
    );
    writeConsumerProject(
      consumerDir,
      [
        "import assert from 'node:assert/strict';",
        "import { pathToFileURL } from 'node:url';",
        "import { join } from 'node:path';",
        "const mod = await import(pathToFileURL(join(process.env.CRATER_TARGET_DIR, 'index.mjs')).href);",
        'assert.equal(mod.computeTotal([10, 20, 30]), 60);',
        "assert.equal(process.env.DEMO_FLAG, 'enabled');",
        "console.log('consumer-a ok');",
      ].join('\n'),
    );

    const manifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      name: 'clean-upgrade',
      consumers: [
        {
          id: 'consumer-a',
          repo: './consumer-a',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: { DEMO_FLAG: 'enabled' },
        },
      ],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const cli = runCliSubprocess([
      '--manifest', manifestPath,
      '--base', baseDir,
      '--candidate', candidateDir,
      '--json',
    ]);
    assert.equal(cli.status, 0, `expected exit 0, got ${String(cli.status)}; stderr=${cli.stderr}`);

    const verified = verifyCraterReceipt(parseJson(cli.stdout));
    assert.equal(verified.ok, true, verified.ok ? '' : verified.error);
    if (!verified.ok) return;

    const receipt: CraterReceipt = verified.value;
    assert.equal(receipt.schema, CRATER_RECEIPT_SCHEMA);
    assert.equal(receipt.verdict, 'ALLOW');
    assert.notEqual(receipt.baseSha, receipt.candidateSha);
    assert.equal(receipt.summary.total, 1);
    assert.equal(receipt.summary.passed, 1);
    assert.equal(receipt.summary.regressions, 0);
    assert.deepEqual(receipt.summary.blockingConsumers, []);
    assert.equal(receipt.consumers[0]?.outcome, 'PASS');
    assert.equal(receipt.consumers[0]?.base.exitCode, 0);
    assert.equal(receipt.consumers[0]?.candidate.exitCode, 0);

    // Tampered receipt must fail verification.
    const tampered = { ...receipt, verdict: 'BLOCK' as const };
    assert.equal(verifyCraterReceipt(tampered).ok, false);
  });
});

test('planted breaking export/contract change in candidate -> BLOCK (REGRESSION, exit 1)', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const consumerDir = join(root, 'consumer-contract');
    const manifestPath = join(root, 'crater.manifest.json');

    writeTargetPackage(baseDir, 'export function formatMoney(cents) { return `$${(cents / 100).toFixed(2)}`; }\n');
    writeTargetPackage(candidateDir, 'export function renderCurrency(cents) { return `$${(cents / 100).toFixed(2)}`; }\n');

    writeConsumerProject(
      consumerDir,
      [
        "import assert from 'node:assert/strict';",
        "import { pathToFileURL } from 'node:url';",
        "import { join } from 'node:path';",
        "const mod = await import(pathToFileURL(join(process.env.CRATER_TARGET_DIR, 'index.mjs')).href);",
        "assert.equal(typeof mod.formatMoney, 'function', 'formatMoney export missing');",
        "assert.equal(mod.formatMoney(250), '$2.50');",
      ].join('\n'),
    );

    const manifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        {
          id: 'consumer-contract',
          repo: './consumer-contract',
          checkCmd: 'node check.mjs',
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: {},
        },
      ],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const cli = runCliSubprocess([
      '--manifest', manifestPath,
      '--base', baseDir,
      '--candidate', candidateDir,
      '--json',
    ]);
    assert.equal(cli.status, 1, `expected exit 1 on REGRESSION, got ${String(cli.status)}`);

    const verified = verifyCraterReceipt(parseJson(cli.stdout));
    assert.equal(verified.ok, true);
    if (!verified.ok) return;

    assert.equal(verified.value.verdict, 'BLOCK');
    assert.equal(verified.value.summary.regressions, 1);
    assert.deepEqual(verified.value.summary.regressionConsumers, ['consumer-contract']);
    assert.deepEqual(verified.value.summary.blockingConsumers, ['consumer-contract']);
    assert.equal(verified.value.consumers[0]?.outcome, 'REGRESSION');
    assert.equal(verified.value.consumers[0]?.blocking, true);
    assert.equal(verified.value.consumers[0]?.blockReason, 'REGRESSION');
    assert.equal(verified.value.consumers[0]?.base.exitCode, 0);
    assert.notEqual(verified.value.consumers[0]?.candidate.exitCode, 0);
  });
});

test('pre-existing baseline failure -> PRE_EXISTING_FAIL (never marked green) and FIXED classification', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const brokenConsumer = join(root, 'consumer-already-red');
    const fixedConsumer = join(root, 'consumer-gets-fixed');

    writeTargetPackage(baseDir, 'export const version = 1;\nexport const fixedBug = false;\n');
    writeTargetPackage(candidateDir, 'export const version = 2;\nexport const fixedBug = true;\n');

    writeConsumerProject(
      brokenConsumer,
      "import assert from 'node:assert/strict'; assert.equal(1, 2, 'pre-existing broken assertion');\n",
    );
    writeConsumerProject(
      fixedConsumer,
      [
        "import assert from 'node:assert/strict';",
        "import { pathToFileURL } from 'node:url';",
        "import { join } from 'node:path';",
        "const mod = await import(pathToFileURL(join(process.env.CRATER_TARGET_DIR, 'index.mjs')).href);",
        'assert.equal(mod.fixedBug, true);',
      ].join('\n'),
    );

    const manifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        {
          id: 'consumer-already-red',
          repo: './consumer-already-red',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: {},
        },
        {
          id: 'consumer-gets-fixed',
          repo: './consumer-gets-fixed',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: {},
        },
      ],
    };

    const receipt = await runConsumerManifestCrater(manifest, {
      baseDir,
      candidateDir,
      manifestDir: root,
    });

    assert.equal(receipt.verdict, 'ALLOW');
    assert.equal(receipt.summary.passed, 0, 'PRE_EXISTING_FAIL must never increment passed');
    assert.equal(receipt.summary.preExistingFails, 1);
    assert.deepEqual(receipt.summary.preExistingFailConsumers, ['consumer-already-red']);
    assert.equal(receipt.summary.fixed, 1);
    assert.equal(receipt.consumers[0]?.outcome, 'PRE_EXISTING_FAIL');
    assert.equal(receipt.consumers[0]?.blocking, false);
    assert.match(receipt.consumers[0]?.note ?? '', /not marked green/i);
    assert.equal(receipt.consumers[1]?.outcome, 'FIXED');

    const strictReceipt = await runConsumerManifestCrater(manifest, {
      baseDir,
      candidateDir,
      manifestDir: root,
      strictBaseline: true,
    });
    assert.equal(strictReceipt.verdict, 'BLOCK');
    assert.equal(strictReceipt.consumers[0]?.outcome, 'PRE_EXISTING_FAIL');
    assert.equal(strictReceipt.consumers[0]?.blocking, true);
    assert.equal(strictReceipt.consumers[0]?.blockReason, 'INCONCLUSIVE_BLOCK');
  });
});

test('hung consumer command -> TIMEOUT (INCONCLUSIVE_BLOCK, exit 1) while optional timeout does not block', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const hangOnCandidate = join(root, 'consumer-hang');
    const manifestPath = join(root, 'crater.manifest.json');

    writeTargetPackage(baseDir, 'export const hang = false;\n');
    writeTargetPackage(candidateDir, 'export const hang = true;\n');

    writeConsumerProject(
      hangOnCandidate,
      [
        "import { pathToFileURL } from 'node:url';",
        "import { join } from 'node:path';",
        "const mod = await import(pathToFileURL(join(process.env.CRATER_TARGET_DIR, 'index.mjs')).href);",
        'if (mod.hang) { const t = setInterval(() => {}, 60_000); t.ref(); }',
      ].join('\n'),
    );

    const requiredManifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        {
          id: 'consumer-hang-required',
          repo: './consumer-hang',
          checkCmd: 'node check.mjs',
          timeoutMs: 250,
          required: true,
          isolatedEnv: {},
        },
      ],
    };
    writeFileSync(manifestPath, JSON.stringify(requiredManifest, null, 2));

    const cli = runCliSubprocess([
      '--manifest', manifestPath,
      '--base', baseDir,
      '--candidate', candidateDir,
      '--json',
    ]);
    assert.equal(cli.status, 1, `expected exit 1 on TIMEOUT, got ${String(cli.status)}`);

    const verified = verifyCraterReceipt(parseJson(cli.stdout));
    assert.equal(verified.ok, true);
    if (!verified.ok) return;

    assert.equal(verified.value.verdict, 'BLOCK');
    assert.equal(verified.value.summary.timeouts, 1);
    assert.equal(verified.value.summary.inconclusiveBlocks, 1);
    assert.equal(verified.value.consumers[0]?.outcome, 'TIMEOUT');
    assert.equal(verified.value.consumers[0]?.blocking, true);
    assert.equal(verified.value.consumers[0]?.blockReason, 'INCONCLUSIVE_BLOCK');
    assert.equal(verified.value.consumers[0]?.base.status, 'PASS');
    assert.equal(verified.value.consumers[0]?.candidate.status, 'TIMEOUT');
    assert.equal(verified.value.consumers[0]?.candidate.timedOut, true);

    const optionalManifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        {
          id: 'consumer-hang-optional',
          repo: './consumer-hang',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 200,
          required: false,
          isolatedEnv: {},
        },
      ],
    };
    const optionalReceipt = await runConsumerManifestCrater(optionalManifest, {
      baseDir,
      candidateDir,
      manifestDir: root,
    });
    assert.equal(optionalReceipt.verdict, 'ALLOW');
    assert.equal(optionalReceipt.consumers[0]?.outcome, 'TIMEOUT');
    assert.equal(optionalReceipt.consumers[0]?.blocking, false);
    assert.equal(optionalReceipt.consumers[0]?.blockReason, null);
  });
});

test('built-in archetype integration blocks release if any archetype fails and allows when both pass', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const consumerDir = join(root, 'consumer-ok');

    writeTargetPackage(baseDir, 'export const ok = true;\n');
    writeTargetPackage(candidateDir, 'export const ok = true;\n');
    writeConsumerProject(consumerDir, 'process.exit(0);\n');

    const manifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        {
          id: 'consumer-ok',
          repo: './consumer-ok',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: {},
        },
      ],
    };

    const allowed = await runConsumerManifestCrater(manifest, {
      baseDir,
      candidateDir,
      manifestDir: root,
      archetypeRunner: () => ({
        ok: true,
        checks: [{ id: 'greenfield-stamp', ok: true, detail: '0 findings' }],
      }),
    });
    assert.equal(allowed.verdict, 'ALLOW');
    assert.equal(allowed.summary.archetypeFailures, 0);
    assert.equal(allowed.archetypes?.ok, true);
    assert.equal(verifyCraterReceipt(allowed).ok, true);

    const blocked = await runConsumerManifestCrater(manifest, {
      baseDir,
      candidateDir,
      manifestDir: root,
      archetypeRunner: () => ({
        ok: false,
        checks: [
          { id: 'greenfield-stamp', ok: true, detail: '0 findings' },
          { id: 'starter-birth', ok: false, detail: 'planted archetype failure' },
        ],
      }),
    });
    assert.equal(blocked.verdict, 'BLOCK');
    assert.equal(blocked.summary.archetypeFailures, 1);
    assert.equal(blocked.archetypes?.ok, false);
    assert.equal(verifyCraterReceipt(blocked).ok, true);
  });
});

test('missing consumer repo -> SETUP_ERROR (fail-closed INCONCLUSIVE_BLOCK when required)', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    writeTargetPackage(baseDir, 'export const ok = true;\n');
    writeTargetPackage(candidateDir, 'export const ok = true;\n');

    const receipt = await runConsumerManifestCrater(
      {
        schema: CRATER_MANIFEST_SCHEMA,
        consumers: [
          {
            id: 'missing-required',
            repo: './does-not-exist',
            checkCmd: ['node', '-e', 'process.exit(0)'],
            timeoutMs: 5_000,
            required: true,
            isolatedEnv: {},
          },
          {
            id: 'missing-optional',
            repo: './also-missing',
            checkCmd: ['node', '-e', 'process.exit(0)'],
            timeoutMs: 5_000,
            required: false,
            isolatedEnv: {},
          },
        ],
      },
      { baseDir, candidateDir, manifestDir: root },
    );

    assert.equal(receipt.verdict, 'BLOCK');
    assert.equal(receipt.summary.setupErrors, 2);
    assert.equal(receipt.summary.inconclusiveBlocks, 1);
    assert.deepEqual(receipt.summary.blockingConsumers, ['missing-required']);
    assert.equal(receipt.consumers[0]?.outcome, 'SETUP_ERROR');
    assert.equal(receipt.consumers[0]?.blockReason, 'INCONCLUSIVE_BLOCK');
    assert.equal(receipt.consumers[1]?.outcome, 'SETUP_ERROR');
    assert.equal(receipt.consumers[1]?.blocking, false);
  });
});

test('isolation guarantees: zero ambient secrets, isolated checkout copy, and targetLinkPath mount', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const consumerDir = join(root, 'consumer-iso');
    const manifestPath = join(root, 'crater.manifest.json');

    writeTargetPackage(baseDir, 'export const tag = "v1";\n');
    writeTargetPackage(candidateDir, 'export const tag = "v1";\n');
    mkdirSync(join(consumerDir, 'node_modules', 'other-dep'), { recursive: true });
    writeFileSync(join(consumerDir, 'node_modules', 'other-dep', 'index.mjs'), 'export const kept = 42;\n');
    writeConsumerProject(
      consumerDir,
      [
        "import assert from 'node:assert/strict';",
        "import { writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "import { tag } from './node_modules/@demo/target/index.mjs';",
        "import { kept } from './node_modules/other-dep/index.mjs';",
        "assert.equal(process.env.CRATER_AMBIENT_SECRET_CANARY, undefined, 'ambient env leaked into consumer!');",
        "assert.equal(process.env.TZ, 'UTC');",
        "assert.equal(tag, 'v1');",
        'assert.equal(kept, 42);',
        "writeFileSync(join(process.env.CRATER_TARGET_DIR, 'dirty-target.txt'), 'mutated');",
        "writeFileSync(join(process.cwd(), 'dirty-consumer.txt'), 'mutated');",
      ].join('\n'),
    );

    const manifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        {
          id: 'consumer-iso',
          repo: './consumer-iso',
          targetLinkPath: 'node_modules/@demo/target',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: {},
        },
      ],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const cli = runCliSubprocess(
      ['--manifest', manifestPath, '--base', baseDir, '--candidate', candidateDir, '--json'],
      { CRATER_AMBIENT_SECRET_CANARY: 'ambient-value-must-not-leak' },
    );
    assert.equal(cli.status, 0, `expected exit 0, got ${String(cli.status)}; stdout=${cli.stdout}; stderr=${cli.stderr}`);
    assert.equal(existsSync(join(baseDir, 'dirty-target.txt')), false, 'baseDir was mutated');
    assert.equal(existsSync(join(candidateDir, 'dirty-target.txt')), false, 'candidateDir was mutated');
    assert.equal(existsSync(join(consumerDir, 'dirty-consumer.txt')), false, 'consumerDir was mutated');
    assert.equal(existsSync(join(consumerDir, 'node_modules', '@demo')), false, 'source node_modules was mutated');
  });
});

test('fail-fast short-circuits after first blocking consumer, HMAC signing verifies, and invalid input exits 2', async () => {
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const regConsumer = join(root, 'consumer-1');
    const okConsumer = join(root, 'consumer-2');
    const manifestPath = join(root, 'crater.manifest.json');

    writeTargetPackage(baseDir, 'export const ok = true;\n');
    writeTargetPackage(candidateDir, 'export const ok = false;\n');
    writeConsumerProject(
      regConsumer,
      [
        "import assert from 'node:assert/strict';",
        "import { pathToFileURL } from 'node:url';",
        "import { join } from 'node:path';",
        "const mod = await import(pathToFileURL(join(process.env.CRATER_TARGET_DIR, 'index.mjs')).href);",
        'assert.equal(mod.ok, true);',
      ].join('\n'),
    );
    writeConsumerProject(okConsumer, 'process.exit(0);\n');

    const manifest: CraterManifest = {
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        {
          id: 'consumer-1',
          repo: './consumer-1',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: {},
        },
        {
          id: 'consumer-2',
          repo: './consumer-2',
          checkCmd: ['node', 'check.mjs'],
          timeoutMs: 10_000,
          required: true,
          isolatedEnv: {},
        },
      ],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const receipt = await runConsumerManifestCrater(manifest, {
      baseDir,
      candidateDir,
      manifestDir: root,
      failFast: true,
      signingKey: 'test-signing-key-material',
    });

    assert.equal(receipt.verdict, 'BLOCK');
    assert.equal(receipt.summary.total, 2);
    assert.equal(receipt.summary.executed, 1);
    assert.equal(receipt.summary.skippedByFailFast, 1);
    assert.equal(typeof receipt.signature, 'string');
    assert.equal(verifyCraterReceipt(receipt, 'test-signing-key-material').ok, true);
    assert.equal(verifyCraterReceipt(receipt, 'wrong-key').ok, false);

    const missingArgs = runCliSubprocess(['--manifest', manifestPath]);
    assert.equal(missingArgs.status, 2);

    const badManifestPath = join(root, 'bad.manifest.json');
    writeFileSync(badManifestPath, JSON.stringify({ schema: 'wrong/1', consumers: [] }));
    const badManifestCli = runCliSubprocess([
      '--manifest', badManifestPath,
      '--base', baseDir,
      '--candidate', candidateDir,
    ]);
    assert.equal(badManifestCli.status, 2);

    await assert.rejects(
      () => runConsumerManifestCrater({ schema: 'wrong/1', consumers: [] }, { baseDir, candidateDir }),
      CraterInputError,
    );
  });
});

test('manifest parser and classifier unit boundaries fail closed on invalid fields', () => {
  assert.equal(parseCraterManifest(null).ok, false);
  assert.equal(parseCraterManifest({ schema: CRATER_MANIFEST_SCHEMA, consumers: [] }).ok, false);
  assert.equal(
    parseCraterManifest({
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [
        { id: 'dup', repo: './a', checkCmd: 'true', required: true },
        { id: 'dup', repo: './b', checkCmd: 'true', required: true },
      ],
    }).ok,
    false,
  );
  assert.equal(
    parseCraterManifest({
      schema: CRATER_MANIFEST_SCHEMA,
      consumers: [{ id: 'bad-env', repo: './a', checkCmd: 'true', required: true, isolatedEnv: { TZ: 'America/New_York' } }],
    }).ok,
    false,
  );

  const sidePass = { status: 'PASS' as const, exitCode: 0, signal: null, durationMs: 5, timedOut: false, outputExcerpt: '' };
  const sideFail = { status: 'FAIL' as const, exitCode: 1, signal: null, durationMs: 5, timedOut: false, outputExcerpt: '' };
  const sideTimeout = { status: 'TIMEOUT' as const, exitCode: null, signal: 'SIGKILL', durationMs: 200, timedOut: true, outputExcerpt: '' };

  assert.equal(classifyConsumer(sidePass, sidePass, true).outcome, 'PASS');
  assert.equal(classifyConsumer(sidePass, sideFail, true).blockReason, 'REGRESSION');
  assert.equal(classifyConsumer(sideFail, sideFail, true).outcome, 'PRE_EXISTING_FAIL');
  assert.equal(classifyConsumer(sideFail, sidePass, true).outcome, 'FIXED');
  assert.equal(classifyConsumer(sidePass, sideTimeout, true).blockReason, 'INCONCLUSIVE_BLOCK');
});

test('bin/siso-kit.ts crater subcommand is live-wired and executes consumer checks', async () => {
  const sisoKitCli = resolve(HERE, '../../bin/siso-kit.ts');
  await withTempWorkspace(async (root) => {
    const baseDir = join(root, 'base');
    const candidateDir = join(root, 'candidate');
    const consumerDir = join(root, 'consumer-wired');
    const manifestPath = join(root, 'crater.manifest.json');

    writeTargetPackage(baseDir, 'export const ok = true;\n');
    writeTargetPackage(candidateDir, 'export const ok = true;\n');
    writeConsumerProject(consumerDir, 'process.exit(0);\n');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: CRATER_MANIFEST_SCHEMA,
        consumers: [
          {
            id: 'consumer-wired',
            repo: './consumer-wired',
            checkCmd: ['node', 'check.mjs'],
            timeoutMs: 10_000,
            required: true,
            isolatedEnv: {},
          },
        ],
      }),
    );

    const res = spawnSync(
      process.execPath,
      [sisoKitCli, 'crater', '--manifest', manifestPath, '--base', baseDir, '--candidate', candidateDir, '--json'],
      { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' }, timeout: 30_000 },
    );
    assert.equal(res.status, 0, `expected exit 0, got ${String(res.status)}; stderr=${res.stderr}`);
    const verified = verifyCraterReceipt(parseJson(res.stdout));
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.equal(verified.value.verdict, 'ALLOW');
      assert.equal(verified.value.summary.passed, 1);
    }
  });
});
