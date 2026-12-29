import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, put, runTs } from '../../test-support/support.ts';
import { field, parseJson, sha256 } from '../contract/contract.api.ts';
import { findPoolPgBin } from '../db/index.ts';
import type { NativeTool } from '../host/native-bin.api.ts';
import { actionVerification } from '../teeth/index.ts';
import { verifyEvidence } from '../truth/evidence-ledger/index.ts';
import { RECOVERY_OBJECTS } from '../teeth/action-verification/index.ts';
import { nativeTool } from './ci-fast-stages.ts';
import { digestReceipt } from './verify-digest.ts';

const profile = {
  schema: 'siso.bedrock-ci/1',
  checks: [{ name: 'suite', cmd: [process.execPath, 'suite.ts'] }],
  clocks: { edit: ['suite'], pr: ['suite'], trunk: ['suite'] },
  runner: { runsOn: 'ubuntu-24.04', cacheDir: 'build', pgPoolMode: 'off' },
  cachePolicy: { edit: 'read-only', pr: 'read-only', trunk: 'on-success' },
};

function consumer(t: TestContext, sandboxBin?: string) {
  const repo = makeTmp(t, 'ci-consumer');
  const output = join(makeTmp(t, 'ci-output'), 'published');
  put(repo, { 'suite.ts': 'process.exitCode = 0;' });
  const run = (gates: Record<string, unknown>, mode = 'off', clock = 'pr') => {
    put(repo, { 'bedrock-ci.json': { ...profile, gates: { static: true, ...gates }, runner: { ...profile.runner, pgPoolMode: mode } } });
    const result = spawnSync(process.execPath, [join(KIT_ROOT, 'bin/siso-ci.ts'), 'run', '--clock', clock], {
      cwd: repo, encoding: 'utf8', timeout: 60_000,
      env: { SISO_SANDBOX_BIN: sandboxBin, PATH: process.env['PATH'], HOME: process.env['HOME'], TZ: 'UTC', PG_BIN: process.env['PG_BIN'],
        ...(process.env['XDG_CACHE_HOME'] ? { XDG_CACHE_HOME: process.env['XDG_CACHE_HOME'] } : {}),
        ...(process.env['XDG_CONFIG_HOME'] ? { XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'] } : {}),
        GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: repo,
        GITHUB_OUTPUT: output, SISO_CI_DEFAULT_BRANCH: 'main', SISO_CI_RUNS_ON: profile.runner.runsOn },
    });
    assert.ifError(result.error);
    const log = result.stdout + result.stderr;
    return {
      log,
      pass() { assert.equal(result.status, 0, log); },
      fail(stage: string) {
        assert.notEqual(result.status, 0, log);
        assert.ok(result.stderr.includes('FAIL ' + stage), log);
      },
    };
  };
  return { repo, run, output };
}

test('legacy wiring and static checks still work without signing or a PG installation', t => {
  const { repo, run } = consumer(t);
  put(repo, { 'pins.json': { pins: { latest: 'v1', consumers: [{ path: 'pin.json', json_path: 'version' }] } }, 'pin.json': { version: 'v1' } });
  const result = run({ 'wiring-gate': { config: 'pins.json' } });
  result.pass();
  assert.match(result.log, /PASS suite/);
  assert.match(result.log, /"stage":"pg-pool","status":"skipped","reason":"off"/);
  assert.doesNotMatch(result.log, /publicKey/);
});

test('fast-gates rejects a dangling local link and signs the repaired clock', t => {
  const { repo, run } = consumer(t);
  const gates = { 'fast-gates': true };
  put(repo, { 'README.md': '[guide](./missing.md)' });
  const red = run(gates);
  red.fail('fast-gates');
  assert.match(red.log, /doc-links/);
  put(repo, { 'missing.md': '# Guide' });
  const green = run(gates);
  green.pass();
  const clock = parseJson(green.log.split('\n').find(line => line.includes('siso.ci-clock/1')) ?? '');
  const installed = (name: NativeTool) => nativeTool({ repo, kit: KIT_ROOT, env: process.env }, name) !== undefined;
  assert.equal(field(clock, 'engine'), installed('siso-fast-gates') ? 'rust' : 'ts');
  const receipt = field(clock, 'evidence');
  const file = join(repo, String(field(receipt, 'file')));
  assert.equal(sha256(readFileSync(file)), field(receipt, 'digest'));
  assert.equal(field(receipt, 'cas'), installed('siso-fast-cas') ? 'rust' : 'ts');
  const plan = field(receipt, 'plan');
  const publicKey = createPublicKey(String(field(receipt, 'publicKey')));
  const verified = verifyEvidence(JSON.stringify(field(receipt, 'ledger')), {
    runId: String(field(plan, 'runId')), inputsSha256: String(field(plan, 'inputsSha256')), tests: ['fast-gates', 'static'],
  }, publicKey);
  assert.equal(verified.ok, true);
  if (field(receipt, 'cas') === 'rust') {
    const object = join(repo, '.out/ci/receipts', String(field(plan, 'runId')), 'objects', String(field(receipt, 'digest')));
    assert.deepEqual(readFileSync(object), readFileSync(file));
  }
});

test('narrowTsgolint catches an unhandled call across a module boundary', t => {
  const { repo, run } = consumer(t);
  const gates = { narrowTsgolint: { targets: ['use.ts'], modules: ['save.ts', 'unrelated.ts'] } };
  put(repo, {
    'tsconfig.json': { compilerOptions: { target: 'es2023' }, include: ['*.ts'] },
    'use.ts': "import { save } from './save'; save();", 'save.ts': 'export async function save() {}', 'unrelated.ts': 'export {};',
  });
  const red = run(gates);
  red.fail('narrowTsgolint');
  assert.match(red.log, /"narrowed":true/);
  put(repo, { 'use.ts': "import { save } from './save'; void save();" });
  run(gates).pass();
});

test('mutation-gate rejects a survivor, admits a real kill and reuses only an unchanged green snapshot', t => {
  const { repo, run } = consumer(t);
  const source = 'export const size = 1;';
  const gates = { 'mutation-gate': { target: 'size.ts', tests: ['size.test.ts'],
    mutants: [{ id: 'larger', offset: source.indexOf('1'), from: '1', to: '2' }] } };
  const suite = (check: string) => put(repo, { 'size.ts': source, 'size.test.ts': `
    import { test } from 'node:test';
    import assert from 'node:assert/strict';
    import { size } from './size.ts';
    test('size', () => assert.ok(${check}));` });
  suite('size > 0');
  const red = run(gates);
  red.fail('mutation-gate');
  assert.match(red.log, /survived/);
  suite('size === 1');
  const cold = run(gates, 'off', 'trunk');
  cold.pass();
  assert.match(cold.log, /"cached":false/);
  const warm = run({ ...gates, 'action-verification': { required: ['mutation-gate', 'static'] } });
  warm.pass();
  assert.match(warm.log, /"cached":true/);
  suite('size > 0');
  run(gates).fail('mutation-gate');
});

test('evidence-ledger rejects a changed signature before trunk publication', t => {
  const { repo, run, output } = consumer(t);
  put(repo, { 'suite.ts': `
    import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
    const root = '.out/ci/receipts/';
    const file = root + readdirSync(root)[0] + '/inputs.json';
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, original.replace(/"signature":"(.)/, (_, c) => '"signature":"' + (c === 'A' ? 'B' : 'A')));` });
  const result = run({ 'evidence-ledger': true }, 'off', 'trunk');
  result.fail('evidence-ledger');
  assert.match(result.log, /Invalid evidence signature/);
  assert.equal(existsSync(output), false);
});

test('a static command changing the inputs cannot earn a signed green receipt', t => {
  const { repo, run, output } = consumer(t);
  put(repo, { 'suite.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('input.ts', 'changed');" });
  const result = run({ 'evidence-ledger': true }, 'off', 'trunk');
  result.fail('evidence-ledger');
  assert.match(result.log, /checkout changed/);
  assert.equal(existsSync(output), false);
});

test('action-verification demands exact signed coverage, sufficient recovery time and a bound write', t => {
  const { repo, run } = consumer(t);
  const gate = { required: ['static'], recovery: 'recovery.json', limitSeconds: 60, write: 'write.json' };
  const gates = { 'action-verification': gate };
  const manifest = {
    maxRecoverySeconds: 60, supportSeconds: 120, windows: Object.fromEntries(RECOVERY_OBJECTS.map(name => [name, 120])),
    runtimeOwner: 'worker', stateFence: { boundary: 'outbox', writers: ['worker'] },
    rollback: { action: 'restore', receiptId: 'probe', durationSeconds: 50, verified: true }, healthProbe: { id: 'health', timeoutSeconds: 10 },
  };
  const intent = { channel: 'outbox', accountId: 'account', operation: 'save', intentId: 'item' } as const;
  const key = actionVerification.canonicalWriteKey(intent), payloadHash = sha256('body');
  const request = { ...intent, payload: 'body', payloadHash, idempotencyKey: key, mode: 'preview_only' };
  const checks = { authorized: true, rateAllowed: true, pins: [{ key, payloadHash, status: 'PASS', mutationApplied: true, triggeredCheck: 'payload-drift' }] };
  put(repo, { 'recovery.json': manifest, 'write.json': { request, checks } });
  run(gates).pass();
  run({ 'action-verification': { required: ['static', 'mutation-gate'] } }).fail('action-verification');
  put(repo, { 'recovery.json': { ...manifest, supportSeconds: 121 } });
  const short = run(gates);
  short.fail('action-verification');
  assert.match(short.log, /window.data/);
  put(repo, { 'recovery.json': manifest, 'write.json': { request: { ...request, payload: 'changed' }, checks } });
  const drift = run(gates);
  drift.fail('action-verification');
  assert.match(drift.log, /payloadHash/);
});

test('app-checks rejects an adapter accepting an empty backup and an inconclusive adapter', t => {
  const { repo, run } = consumer(t);
  const gates = { 'app-checks': { adapter: 'backup.ts' } };
  const adapter = (testBody: string) => put(repo, { 'backup.ts': `
    export const emptyBackupIsRefused = {
      real: async () => new Uint8Array(4), fresh: async () => new Uint8Array(1), passes: async bytes => ${testBody}
    };` });
  adapter('true');
  run(gates).fail('app-checks');
  adapter('false');
  run(gates).fail('app-checks');
  adapter('bytes.length === 4');
  run(gates).pass();
});

test('PG16 recycle exposes a warm clone with the same OID and no old rows, then closes the socket', t => {
  const { repo, run } = consumer(t);
  try { findPoolPgBin(); } catch {
    const off = run({});
    off.pass();
    assert.match(off.log, /"status":"skipped","reason":"off"/);
    run({}, 'recycle').fail('pg-pool');
    return;
  }
  put(repo, {
    'migrations/001.sql': 'CREATE TABLE items(id integer);',
    'suite.ts': `
      import assert from 'node:assert/strict';
      import { writeFileSync } from 'node:fs';
      import { resolve } from 'node:path';
      import { PgPoolClient, PgConn } from '${join(KIT_ROOT, 'packages/db/index.ts')}';
      const client = await PgPoolClient.open();
      try {
        const lease = () => client.lease({ template: 'sample', tier: 'clone', migrationsDir: resolve('migrations') });
        const scalar = async (db, sql) => {
          const conn = await PgConn.connect(db);
          try { return (await conn.query(sql)).rows[0]?.[0]; } finally { await conn.close(); }
        };
        const oid = 'SELECT oid FROM pg_database WHERE datname = current_database()';
        const a = await lease(), before = await scalar(a, oid);
        assert.ok(before);
        await scalar(a, 'INSERT INTO items VALUES (1)');
        assert.equal((await client.release(a.leaseId)).reason, 'clean');
        const b = await lease();
        assert.equal(await scalar(b, oid), before);
        assert.equal(await scalar(b, 'SELECT count(*) FROM items'), '0');
        await client.release(b.leaseId);
        writeFileSync('.out/socket', process.env.SISO_PG_POOL_SOCK);
      } finally { client.close(); }`,
  });
  run({}, 'recycle').pass();
  assert.equal(existsSync(readFileSync(join(repo, '.out/socket'), 'utf8')), false);
});

test('healer refuses a missing timeout on edit without changing the file, then accepts the CLI repair', t => {
  const { repo, run } = consumer(t);
  const gates = { healer: { targets: ['read.ts'] } };
  const original = 'export const read = (url: string) => fetch(url)\n';
  put(repo, { 'read.ts': original });
  const red = run(gates, 'off', 'edit');
  red.fail('healer');
  assert.match(red.log, /"status":"fixable","applied":\["fetch-signal"\]/);
  assert.doesNotMatch(red.log, /PASS suite/);
  assert.equal(readFileSync(join(repo, 'read.ts'), 'utf8'), original);
  const fix = runTs('bin/siso.ts', ['heal', '--fix', 'read.ts'], { cwd: repo });
  assert.equal(fix.status, 0, fix.stderr);
  assert.match(readFileSync(join(repo, 'read.ts'), 'utf8'), /AbortSignal.timeout/);
  const green = run(gates, 'off', 'edit');
  green.pass();
  assert.match(green.log, /"tests":\["healer","static"\]/);
});

test('sandbox records missing capability, never executes unconfined and fails if required', t => {
  const { repo, run } = consumer(t, join(makeTmp(t), 'absent'));
  put(repo, { 'probe.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('escaped', 'bad');" });
  const optional = run({ sandbox: { entry: 'probe.ts' } });
  optional.pass();
  assert.match(optional.log, /"sandbox":"fallback","ran":false/);
  run({ sandbox: { entry: 'probe.ts', required: true } }).fail('sandbox');
  assert.equal(existsSync(join(repo, 'escaped')), false);
});

if (process.platform === 'linux') {
  test('Landlock rejects a write in the checkout and admits a read through the same CI stage', t => {
    const target = makeTmp(t, 'ci-landlock');
    const manifest = join(KIT_ROOT, 'crates/siso-sandbox/Cargo.toml');
    const build = spawnSync('cargo', ['build', '--locked', '--offline', '--manifest-path', manifest, '--target-dir', target],
      { encoding: 'utf8', timeout: 60_000 });
    assert.equal(build.status, 0, build.error?.message ?? build.stderr);
    const { repo, run } = consumer(t, join(target, 'debug/siso-sandbox'));
    const gates = { sandbox: { entry: 'probe.ts', required: true } };
    put(repo, { 'probe.ts': `
      import { writeFileSync } from 'node:fs';
      try { writeFileSync('escaped', 'bad'); }
      catch (error) { process.exitCode = error.code === 'EACCES' ? 42 : 1; }` });
    const red = run(gates);
    red.fail('sandbox');
    assert.match(red.log, /"sandbox":"landlock","abi":\d+,"status":42/);
    assert.equal(existsSync(join(repo, 'escaped')), false);
    put(repo, { 'probe.ts': "import { readFileSync } from 'node:fs'; readFileSync('suite.ts');" });
    const green = run(gates);
    green.pass();
    assert.match(green.log, /"sandbox":"landlock","abi":\d+,"status":0/);
  });
}

test('curator-gate blocks a protected change and admits a shorter implementation on trunk', t => {
  const { repo, run, output } = consumer(t);
  const gates = { 'curator-gate': { base: 'base', head: 'head', item: 'item.json' } };
  const config = { protected: ['locked.ts'], check: 'node --test --test-reporter=tap check.ts' };
  const check = "import { test } from 'node:test'; import assert from 'node:assert/strict';\n"
    + "import { value } from './value.ts'; test('value', () => assert.equal(value, 1));";
  put(repo, {
    'item.json': { id: 'shorten', action: 'simplify', paths: ['*.ts'], moves: 'L', merge: 'curate' },
    'base/.siso/gate.json': config, 'head/.siso/gate.json': config, 'base/check.ts': check, 'head/check.ts': check,
    'base/locked.ts': 'export const limit = 1;', 'head/locked.ts': 'export const limit = 2;',
    'base/value.ts': 'const one = 1;\nexport const value = one;', 'head/value.ts': 'export const value = 1;',
  });
  const red = run(gates, 'off', 'trunk');
  red.fail('curator-gate');
  assert.match(red.log, /"verdict":"REJECT","failed":\["I"\]/);
  assert.equal(existsSync(output), false);
  put(repo, { 'head/locked.ts': 'export const limit = 1;' });
  const green = run(gates, 'off', 'trunk');
  green.pass();
  assert.match(green.log, /"verdict":"ACCEPT"/);
  assert.equal(readFileSync(output, 'utf8'), 'publish=true\n');
});

test('cost-ledger rejects combined spend above the cap and accepts the exact limit', t => {
  const { repo, run } = consumer(t);
  const gates = { 'cost-ledger': { input: 'cost.json' } };
  const event = { clientSlug: 'sample', route: 'local', cashCents: 0, shadowListCents: 5,
    acceptedChanges: 1, slotCapacityUnits: 2, slotUsedUnits: 1 };
  const setCap = (sample: number) => put(repo, { 'cost.json': { events: [event, event], clientCapsCents: { sample } } });
  setCap(9);
  const red = run(gates);
  red.fail('cost-ledger');
  assert.match(red.log, /"exceeded":1/);
  assert.doesNotMatch(red.log, /sample/);
  setCap(10);
  run(gates).pass();
});

test('nativeTool resolves cached ~/.cache/siso-ecosystem/bin binaries while preserving local and PATH priority', t => {
  const repo = makeTmp(t, 'ci-native-repo');
  const kit = makeTmp(t, 'ci-native-kit');
  const home = makeTmp(t, 'ci-native-home');
  const pathDir = makeTmp(t, 'ci-native-path');
  const customDir = makeTmp(t, 'ci-native-custom');
  const baseEnv: NodeJS.ProcessEnv = { HOME: home, PATH: pathDir };

  // Absent everywhere -> undefined (TS fallback).
  assert.equal(nativeTool({ repo, kit, env: baseEnv }, 'siso-fast-gates'), undefined);
  assert.equal(nativeTool({ repo, kit, env: baseEnv }, 'siso-fast-cas'), undefined);

  // Cached binaries in ~/.cache/siso-ecosystem/bin/<name>-<platform>-<arch> are resolved and checksum-verified.
  const cacheBinDir = join(home, '.cache', 'siso-ecosystem', 'bin');
  mkdirSync(cacheBinDir, { recursive: true });
  const suffix = `${process.platform}-${process.arch}`;
  const cachedGatesName = `siso-fast-gates-${suffix}`;
  const cachedCasName = `siso-fast-cas-${suffix}`;
  const cachedGates = join(cacheBinDir, cachedGatesName);
  const cachedCas = join(cacheBinDir, cachedCasName);
  writeFileSync(cachedGates, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(cachedCas, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(cacheBinDir, 'checksums.sha256'), [
    `${sha256(readFileSync(cachedGates))}  ${cachedGatesName}`,
    `${sha256(readFileSync(cachedCas))}  ${cachedCasName}`,
  ].join('\n') + '\n');

  assert.equal(nativeTool({ repo, kit, env: baseEnv }, 'siso-fast-gates'), cachedGates);
  assert.equal(nativeTool({ repo, kit, env: baseEnv }, 'siso-fast-cas'), cachedCas);
  assert.equal(nativeTool({ repo, kit, env: { ...baseEnv, SISO_NATIVE_OFF: '1' } }, 'siso-fast-gates'), undefined);

  // SISO_NATIVE_BIN_DIR overrides the default cache directory.
  const customCas = join(customDir, cachedCasName);
  writeFileSync(customCas, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(nativeTool({ repo, kit, env: { ...baseEnv, SISO_NATIVE_BIN_DIR: customDir } }, 'siso-fast-cas'), customCas);

  // $PATH takes priority over ~/.cache/siso-ecosystem/bin.
  const pathGates = join(pathDir, 'siso-fast-gates');
  writeFileSync(pathGates, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(nativeTool({ repo, kit, env: { HOME: home, PATH: [pathDir, '/nonexistent'].join(delimiter) } }, 'siso-fast-gates'), pathGates);

  // Local crates/<name>/target/release takes priority over $PATH and cache.
  const localDir = join(kit, 'crates', 'siso-fast-gates', 'target', 'release');
  mkdirSync(localDir, { recursive: true });
  const localGates = join(localDir, 'siso-fast-gates');
  writeFileSync(localGates, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(nativeTool({ repo, kit, env: baseEnv }, 'siso-fast-gates'), localGates);
});

test('ci-fast runs cached ~/.cache/siso-ecosystem/bin binaries end-to-end for fast-gates and fast-cas', t => {
  const repo = makeTmp(t, 'ci-cached-consumer');
  const home = makeTmp(t, 'ci-cached-home');
  const output = join(makeTmp(t, 'ci-cached-output'), 'published');
  const cacheBinDir = join(home, '.cache', 'siso-ecosystem', 'bin');
  mkdirSync(cacheBinDir, { recursive: true });
  const suffix = `${process.platform}-${process.arch}`;
  const gatesName = `siso-fast-gates-${suffix}`;
  const casName = `siso-fast-cas-${suffix}`;
  const gatesBin = join(cacheBinDir, gatesName);
  const casBin = join(cacheBinDir, casName);
  const gatesReport = JSON.stringify({
    schema: 'siso-fast-gates/1',
    ok: true,
    gates: [{ id: 'doc-links', ok: true }, { id: 'secrets', ok: true }],
  });
  writeFileSync(gatesBin, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(gatesReport + '\n')});\n`);
  writeFileSync(casBin, `#!${process.execPath}\n`
    + `import { createHash } from 'node:crypto';\n`
    + `import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';\n`
    + `import { join } from 'node:path';\n`
    + `const [op, target, , dir] = process.argv.slice(2);\n`
    + `const objects = join(dir, 'objects');\n`
    + `mkdirSync(objects, { recursive: true });\n`
    + `if (op === 'put') {\n`
    + `  const digest = createHash('sha256').update(readFileSync(target)).digest('hex');\n`
    + `  copyFileSync(target, join(objects, digest));\n`
    + `  process.stdout.write(JSON.stringify({ ok: true, digest }) + '\\n');\n`
    + `} else {\n`
    + `  const digest = createHash('sha256').update(readFileSync(join(objects, target))).digest('hex');\n`
    + `  process.stdout.write(JSON.stringify({ ok: digest === target, digest }) + '\\n');\n`
    + `}\n`);
  chmodSync(gatesBin, 0o755);
  chmodSync(casBin, 0o755);
  writeFileSync(join(cacheBinDir, 'checksums.sha256'), [
    `${sha256(readFileSync(gatesBin))}  ${gatesName}`,
    `${sha256(readFileSync(casBin))}  ${casName}`,
  ].join('\n') + '\n');

  put(repo, {
    'suite.ts': 'process.exitCode = 0;',
    'bedrock-ci.json': { ...profile, gates: { static: true, 'fast-gates': true }, runner: { ...profile.runner, pgPoolMode: 'off' } },
  });
  const result = spawnSync(process.execPath, [join(KIT_ROOT, 'bin/siso-ci.ts'), 'run', '--clock', 'pr'], {
    cwd: repo, encoding: 'utf8', timeout: 60_000,
    env: {
      PATH: dirname(process.execPath), HOME: home, TZ: 'UTC',
      GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: repo,
      GITHUB_OUTPUT: output, SISO_CI_DEFAULT_BRANCH: 'main', SISO_CI_RUNS_ON: profile.runner.runsOn,
    },
  });
  assert.ifError(result.error);
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 0, log);
  const clock = parseJson(log.split('\n').find(line => line.includes('siso.ci-clock/1')) ?? '');
  assert.equal(field(clock, 'engine'), 'rust');
  const receipt = field(clock, 'evidence');
  assert.equal(field(receipt, 'cas'), 'rust');
  const plan = field(receipt, 'plan');
  const file = join(repo, String(field(receipt, 'file')));
  const object = join(repo, '.out/ci/receipts', String(field(plan, 'runId')), 'objects', String(field(receipt, 'digest')));
  assert.deepEqual(readFileSync(object), readFileSync(file));
});

test('fast-gates runs the gates the contract names and never passes one it cannot run', t => {
  const { repo, run } = consumer(t);
  put(repo, { 'README.md': '[guide](./missing.md)' });
  run({ 'fast-gates': { only: ['secrets'] } }).pass();
  run({ 'fast-gates': { only: ['doc-links'] } }).fail('fast-gates');
  const stubs = run({ 'fast-gates': { only: ['no-prod-stubs'] } });
  if (nativeTool({ repo, kit: KIT_ROOT, env: process.env }, 'siso-fast-gates')) stubs.pass();
  else assert.match(stubs.log, /install siso-fast-gates to run no-prod-stubs/);
  for (const only of [[], ['made-up'], ['secrets', 'secrets'], 'some']) assert.match(run({ 'fast-gates': { only } }).log, /fast-gates\.only needs/);
});

test('sql-safety names the statement that would lose data, and a folder without SQL proves nothing', t => {
  const { repo, run } = consumer(t);
  const gates = { 'sql-safety': { migrations: 'migrations', staticOnly: true } };
  put(repo, { 'migrations/001.sql': 'DROP TABLE accounts;' });
  const red = run(gates);
  red.fail('sql-safety');
  assert.match(red.log, /CI digest: red in sql-safety[^]*migrations\/001\.sql/);
  put(repo, { 'migrations/001.sql': 'CREATE TABLE items(id integer);' });
  run(gates).pass();
  put(repo, { 'empty/readme.txt': 'none' });
  run({ 'sql-safety': { migrations: 'empty', staticOnly: true } }).fail('sql-safety');
});

test('doctor stops a machine without a needed tool, and warm-evict only reports outside a trusted push', t => {
  const { repo, run } = consumer(t), warm = makeTmp(t, 'ci-warm');
  run({ doctor: { tools: ['git'] } }).pass();
  const red = run({ doctor: { tools: ['no-such-tool'], paths: ['absent'] } });
  red.fail('doctor');
  assert.match(red.log, /tool:no-such-tool/);
  assert.doesNotMatch(red.log, /PASS suite/);
  put(warm, { '.cache/siso-ci/warm/old/data': 'x'.repeat(4096) });
  put(repo, { 'keep.txt': '1' });
  const contract = { ...profile, gates: { static: true, 'warm-evict': { maxBytes: '1k', maxIdleHours: 0.0001 } } };
  put(repo, { 'bedrock-ci.json': contract });
  utimesSync(join(warm, '.cache/siso-ci/warm/old/data'), 1, 1);
  utimesSync(join(warm, '.cache/siso-ci/warm/old'), 1, 1);
  const result = spawnSync(process.execPath, [join(KIT_ROOT, 'bin/siso-ci.ts'), 'run', '--clock', 'pr'], {
    cwd: repo, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env['PATH'], HOME: warm },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /"stage":"warm-evict","ok":true,"applied":false/);
  assert.ok(existsSync(join(warm, '.cache/siso-ci/warm/old/data')));
});

test('a long failure ends in a small digest, checks get the fast environment, and shards share the checks without publishing', t => {
  const { repo } = consumer(t), output = join(makeTmp(t, 'ci-shard'), 'published');
  const names = ['one', 'two', 'three'];
  put(repo, {
    'suite.ts': `
      import assert from 'node:assert/strict';
      const { TMPDIR, XDG_CACHE_HOME, CARGO_BUILD_JOBS, TZ } = process.env;
      assert.match(TMPDIR, /siso-ci-/);
      assert.ok(XDG_CACHE_HOME && Number(CARGO_BUILD_JOBS) >= 1);
      assert.equal(TZ, 'UTC');`,
    'loud.ts': "for (let i = 0; i < 5000; i++) console.log('ok ' + i + ' - fine'); console.log('not ok 5001 - the one that matters'); process.exitCode = 1;",
    'bedrock-ci.json': { ...profile, gates: { static: true }, checks: [...names.map(name => ({ name, cmd: [process.execPath, 'suite.ts'] })),
      { name: 'loud', cmd: [process.execPath, 'loud.ts'] }], clocks: { edit: ['loud'], pr: names, trunk: names } },
  });
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(KIT_ROOT, 'bin/siso-ci.ts'), 'run', ...args], {
      cwd: repo, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env['PATH'], HOME: process.env['HOME'],
        ...(process.env['XDG_CACHE_HOME'] ? { XDG_CACHE_HOME: process.env['XDG_CACHE_HOME'] } : {}),
        ...(process.env['XDG_CONFIG_HOME'] ? { XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'] } : {}),
        GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_ACTIONS: 'true',
        GITHUB_WORKSPACE: repo, GITHUB_OUTPUT: output, SISO_CI_DEFAULT_BRANCH: 'main', SISO_CI_RUNS_ON: profile.runner.runsOn },
    });
    return { status, stdout, stderr };
  };
  const loud = run('--clock', 'edit');
  assert.equal(loud.status, 1);
  assert.ok(Buffer.byteLength(loud.stderr) < 4096);
  assert.match(loud.stderr, /CI digest: red in static[^]*\[tap\] the one that matters[^]*fingerprint/);
  const again = digestReceipt(loud.stdout, { exitCode: 1 });
  assert.deepEqual([again.verdict, again.failures.map(one => one.name)], ['red', ['static']], again.problem);
  const seen = ['1/2', '2/2'].flatMap(shard => {
    const part = run('--clock', 'trunk', '--shard', shard);
    assert.equal(part.status, 0, part.stdout + part.stderr);
    return [...part.stdout.matchAll(/^PASS (one|two|three)\b/gm)].map(match => match[1] ?? '');
  });
  assert.deepEqual(seen.toSorted(), names.toSorted());
  assert.equal(existsSync(output), false, 'a shard publishes nothing');
  assert.equal(run('--clock', 'pr', '--shard', '4/4').status, 2);
  assert.equal(run('--clock', 'pr', '--shard', '0/2').status, 2);
  const whole = run('--clock', 'trunk');
  assert.equal(whole.status, 0, whole.stdout + whole.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'publish=true\n');
  assert.match(readFileSync(join(repo, '.out/ci/passport-slots.json'), 'utf8'), /"secretScanDigest":"[0-9a-f]{64}"/);
});
