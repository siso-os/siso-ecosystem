import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { makeTmp, put } from '../../test-support/support.ts';
import { doctor, init, readLock, sync } from './kit.ts';

const params = { name: 'adopt', role: 'client', liveHosts: [], trunks: ['main'], owners: [] } as const;
const read = (dir: string, name: string) => parseJson(readFileSync(join(dir, name), 'utf8'));

const scar = (id: string, machineGuard: string) => ({ id, machineGuard, safeToDeleteWhen: 'covered by the compiler' });
const ledger = (...scars: readonly (ReturnType<typeof scar> & { fast?: boolean })[]) => ({ schema: 'siso.scars/1', scars });

test('doctor runs a shared fast guard once per invocation and reports every affected scar on failure, skip or empty test', async (t) => {
  const dir = makeTmp(t, 'fast-scars');
  init(dir, params);
  const guard = 'packages/app/scar.test.ts';
  const fast = { ...scar('S-1', guard), fast: true };
  const setup = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
  put(dir, {
    'SCARS.json': ledger(fast),
    'ops/memory/SCARS.json': ledger({ ...fast, id: 'S-2', machineGuard: './' + guard }),
    [guard]: setup + "import { appendFileSync } from 'node:fs';\ntest('guard', () => { assert.equal(process.env.TZ, 'UTC'); appendFileSync('runs', 'x'); });\n",
  });
  assert.deepEqual(await doctor(dir), []);
  assert.equal(readFileSync(join(dir, 'runs'), 'utf8'), 'x');
  for (const body of ["test('guard', () => assert.fail('planted'));", "test.skip('guard', () => {});", "test.todo('guard');", '']) {
    put(dir, { [guard]: setup + body + '\n' });
    const errors = (await doctor(dir)).filter((f) => f.rule === 'scars/fast-guard-failed' && f.severity === 'error');
    assert.equal(errors.length, 2, body);
    for (const id of ['S-1', 'S-2']) assert.ok(errors.some((f) => f.message.includes(id) && f.message.includes(guard)), body);
  }
});

test('doctor accepts legacy gate files without running them and rejects missing, directory and non-test fast guards', async (t) => {
  const dir = makeTmp(t, 'legacy-scars');
  init(dir, params);
  const legacy = scar('legacy', 'packages/app/gate.ts');
  const slow = { ...scar('slow', 'packages/app/slow.test.ts'), fast: false };
  put(dir, {
    'SCARS.json': ledger(legacy, slow),
    [legacy.machineGuard]: "throw new Error('must not run');\n",
    [slow.machineGuard]: "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('slow', () => assert.fail('must not run'));\n",
  });
  assert.deepEqual(await doctor(dir), []);
  const outside = makeTmp(t, 'outside-guard');
  put(outside, { 'outside.test.ts': "import { test } from 'node:test';\ntest('outside', () => {});\n" });
  symlinkSync(join(outside, 'outside.test.ts'), join(dir, 'link.test.ts'));
  const invalid = [scar('missing', 'gone.test.ts'), scar('directory', 'packages/app'), { ...legacy, fast: true },
    { ...scar('external', 'link.test.ts'), fast: true }];
  put(dir, { 'SCARS.json': ledger(...invalid) });
  const errors = (await doctor(dir)).filter((f) => f.gate === 'v2/scars' && f.severity === 'error');
  for (const { id, machineGuard } of invalid) assert.ok(errors.some((f) => f.message.includes(id) && f.message.includes(machineGuard)), id);
});

test('stamp and sync preserve both prior and explicit app roots, layout, starter tests and exports', t => {
  const dir = makeTmp(t, 'app-roots');
  const roots = ['ui/index.ts', 'api/handler.ts'];
  put(dir, { 'gates.config.json': { prodEntrypoints: ['ui/index.ts'] } });
  const exports = { '.': './ui/index.ts' };
  init(dir, { ...params, prodEntrypoints: roots }, { git: false, starter: { test: 'day0.test.ts', exports } });
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  assert.deepEqual(lock.params.prodEntrypoints, roots);
  const config = read(dir, 'gates.config.json');
  assert.ok(config && typeof config === 'object' && 'layout' in config && 'prodEntrypoints' in config);
  assert.deepEqual(config.layout, { slices: ['packages/*'], processRoots: [], sharedRoots: ['packages/*'] });
  assert.deepEqual(config.prodEntrypoints, roots);
  const pkg = read(dir, 'package.json');
  assert.ok(pkg && typeof pkg === 'object' && 'exports' in pkg && 'scripts' in pkg && 'devDependencies' in pkg);
  assert.deepEqual(pkg.exports, exports);
  assert.deepEqual(pkg.devDependencies, { '@types/node': '22.20.7', typescript: '6.0.3' });
  assert.ok(pkg.scripts && typeof pkg.scripts === 'object' && 'test' in pkg.scripts);
  assert.match(String(pkg.scripts.test), /packages.*day0\.test\.ts$/);
  assert.deepEqual(sync(dir).updated, []);
  assert.deepEqual(read(dir, 'gates.config.json'), config);
  for (const file of ['index.ts', 'index.test.ts']) assert.equal(existsSync(join(dir, 'packages/app', file)), false);
});

test('a default stamp still supplies the app and a malformed client configuration is rejected before writing', t => {
  const dir = makeTmp(t, 'default-seed');
  init(dir, params, { git: false });
  for (const file of ['index.ts', 'index.test.ts']) assert.equal(existsSync(join(dir, 'packages/app', file)), true);
  for (const cfg of [null, [], { prodEntrypoints: ['../outside'] }, { prodEntrypoints: 'api' }]) {
    const bad = makeTmp(t, 'invalid-entrypoints');
    put(bad, { 'gates.config.json': JSON.stringify(cfg) });
    assert.throws(() => init(bad, params, { git: false }), /object|prodEntrypoints/);
    assert.equal(existsSync(join(bad, 'kit.lock')), false);
  }
});

test('an independent checkout is pinned identically by the launcher and hosted workflow', t => {
  const bedrock = makeTmp(t, 'kernel-ref'), dir = makeTmp(t, 'pinned-client');
  const git = (...args: string[]) => execFileSync('git', ['-C', bedrock, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'kernel');
  const head = git('rev-parse', 'HEAD');
  init(dir, params, { git: false, bedrock });
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  assert.equal(lock.bedrockRef, head);
  const workflow = readFileSync(join(dir, '.github/workflows/verify.yml'), 'utf8');
  assert.ok(workflow.includes('ref: ' + head + '\n'));
  assert.ok(!workflow.includes('UNPINNED'));
});
