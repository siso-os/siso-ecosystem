import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { parseJson } from '../contract/contract.api.ts';
import { inputDigester, manifestContext, runnerHash } from './cache.ts';
import { invoke } from './exec.ts';
import { makeGraph } from './graph.ts';
import { mintManifestV2, signManifestV2, verifyManifestV2, type InputSpec, type ManifestContext } from './manifest.ts';
import { keygenCiSigner } from './proof-envelope.ts';
import { localProofStore } from './proof-store.ts';
import { sha256 } from './state.ts';
import { runSuite } from './suite.ts';
import { nestedTracer, parseTrace, traceEffects } from './trace.ts';
import { publishTrunkManifest } from './trunk.ts';
import { closureVolatility, traceShareable } from './volatility.ts';

const signer = keygenCiSigner(), key = createPrivateKey(signer.privatePem);
const now = Date.UTC(2026, 11, 15), day = '2026-12-15', trunk = 'a'.repeat(40);
const service = sha256('pg16:001.sql');
const pass = { result: 'pass', ms: 4 } as const;
const spec = (kind: InputSpec['kind'], pathOrKey: string, digest: ReturnType<typeof inputDigester>): InputSpec =>
  ({ kind, pathOrKey, digest: digest({ kind, pathOrKey }) });

test('A1–A4 and A6 bind barrel, fixture, SQL content and membership, negative stat, observed env and ambient declarations', t => {
  const root = makeTmp(t, 'inputs');
  const files = { 'index.ts': "export * from './dep.ts'", 'data.json': '{}', 'sql/001.sql': 'select 1', 'global.d.ts': 'declare const x: 1;' };
  put(root, files);
  const env = { OBSERVED: 'green' }, digest = inputDigester(root, env);
  const ctx = manifestContext(root, trunk, day, service);
  const inputs = [spec('O', 'index.ts', digest), spec('O', 'data.json', digest), spec('O', 'sql/001.sql', digest), spec('D', 'sql', digest),
    spec('S', 'optional', digest), spec('E', 'OBSERVED', digest)];
  assert.equal(inputs[4]?.digest, 'missing');
  const payload = mintManifestV2(ctx, signer.kid, { test: { ...pass, inputs: [...inputs, ...inputs] }, red: { ...pass, inputs, result: 'fail' } }, now);
  assert.equal(payload.inputs.length, inputs.length);
  const raw = signManifestV2(payload, key);
  const check = () => verifyManifestV2(raw, signer, manifestContext(root, trunk, day, service), now, digest);
  assert.deepEqual(check(), { hits: ['test'], misses: ['red'] });
  for (const file of ['index.ts', 'data.json', 'sql/001.sql', 'sql/002.sql', 'optional']) {
    put(root, { [file]: 'changed' });
    assert.deepEqual(check(), { hits: [], misses: ['red', 'test'] }, file);
    rmSync(join(root, file));
    put(root, files);
  }
  env.OBSERVED = 'changed';
  assert.deepEqual(check()?.hits, []);
  env.OBSERVED = 'green';
  put(root, { 'global.d.ts': 'declare const x: 2;' });
  assert.equal(check(), null);
});

test('A5–A7 reject invalid context, time window, tampering, action ids, untrusted publishing and wrong signer', t => {
  const root = makeTmp(t, 'signature');
  const ctx: ManifestContext = { ...manifestContext(root, trunk, day, service),
    platform: { os: 'linux', arch: 'arm64', libc: 'glibc', caseSensitiveFs: true } };
  const digest = inputDigester(root);
  const actions = { test: { ...pass, inputs: [spec('X', 'tool', digest)] } };
  const m = mintManifestV2(ctx, signer.kid, actions, now), raw = signManifestV2(m, key);
  const check = (change: Partial<ManifestContext>, at = now, bytes = raw) => verifyManifestV2(bytes, signer, { ...ctx, ...change }, at, digest);
  assert.deepEqual(check({}, m.expiresAt)?.hits, ['test']);
  assert.equal(check({}, now - 1), null);
  assert.equal(check({}, m.expiresAt + 1), null);
  assert.equal(check({}, now, signManifestV2({ ...m, expiresAt: m.expiresAt + 1 }, key)), null);
  assert.equal(check({}, now, Buffer.from(raw.toString().replace('"ms":4', '"ms":5'))), null);
  assert.equal(verifyManifestV2(raw, keygenCiSigner(), ctx, now, digest), null);
  for (const change of [{ todayUtc: '2026-12-16' }, { trunkSha: 'b'.repeat(40) }, { bedrockRef: 'old' }, { policyHash: sha256('old') },
    { nodeVersion: 'different' }, { serviceDigest: sha256('pg16:002.sql') }, { id: 'pr' }]) assert.equal(check(change), null);
  for (const change of [{ os: 'darwin' }, { arch: 'x64' }, { libc: 'musl' }, { caseSensitiveFs: false }]) {
    assert.equal(check({ platform: { ...ctx.platform, ...change } }), null);
  }
  const bad = { ...pass, inputIds: [999], inputHash: sha256('bad'), serviceDigest: service };
  assert.equal(check({}, now, signManifestV2({ ...m, actions: { bad } }, key)), null);
  assert.throws(() => publishTrunkManifest(ctx, actions, {}));
  assert.throws(() => publishTrunkManifest(ctx, actions, { GITHUB_EVENT_NAME: 'pull_request', SISO_CI_SIGNING_KEY_FILE: 'absent' }), /read-only/);
});

test('Ftrace effects block network and in-tree writes, lexer ignores inert prose and preserves clock barriers', t => {
  const root = makeTmp(t, 'effects');
  const clean = traceEffects('W /tmp/outside\nG /repo\u001fgit\u001fstatus\nU 12\n', root);
  const dirty = 'W ' + root + '/target\nN 10.0.0.9 port 80\nO ' + root + '/fixture';
  assert.deepEqual(parseTrace(dirty, root, () => false), [{ kind: 'O', path: 'fixture' }]);
  assert.deepEqual(traceEffects(dirty, root), { machines: ['10.0.0.9 port 80'], writes: ['target'], complete: true });
  for (const line of ['N 10.0.0.9 port 80', 'W ' + root + '/target', '! dirfd']) assert.equal(traceShareable([], traceEffects(line, root), []), false);
  assert.equal(traceShareable(['opaque-env', 'network', 'cross-unit-write'], clean, ['KEY']), true);
  assert.equal(traceShareable([], clean, undefined), false);
  put(root, { 'test.ts': '/* sudo */ const label = "sudo"; // fetch()' });
  const classify = () => { const graph = makeGraph(root); return closureVolatility(graph, graph.closure('test.ts')); };
  assert.deepEqual(classify(), []);
  put(root, { 'test.ts': 'const expiry = Date.now();' });
  assert.equal(traceShareable(classify(), clean, []), false);
});

test('only a test that starts the tracer itself runs untraced; strace and gdb do not count', async t => {
  assert.equal(nestedTracer('O /r/a.ts\nX /usr/bin/strace\nX /usr/bin/gdb\nX /opt/tools/ftrace\n'), '/opt/tools/ftrace');
  assert.equal(nestedTracer('O /opt/ftrace\nX /opt/ftracer\nS /opt/ftrace\n'), null);
  const root = makeTmp(t, 'own-tracer'), own = ['test/siso-test.test.ts', 'packages/deploy/traced-cache.test.ts'], files = [...own, 'test/other.test.ts'];
  put(root, Object.fromEntries(files.map(f => [f, "import {test} from 'node:test'; test('ok',()=>{});"])));
  // The tracer here only fails, so a file is green exactly when it was started without one.
  const green: string[] = [];
  for (const f of files) {
    const run = await invoke({ files: [f], isolation: 'process' },
      { root, scratch: root, tracer: join(root, 'no-such-tracer'), timeoutMs: 30_000, reporter: join(import.meta.dirname, 'reporter.ts') });
    if (run.results[0]?.ok) green.push(f);
  }
  assert.deepEqual(green, own);
});
test('preload records sorted unique keys for read, has, descriptor and enumeration without values', t => {
  const file = join(makeTmp(t, 'env'), 'keys');
  const src = "void process.env.A; void process.env.A; void ('B' in process.env); "
    + "Object.getOwnPropertyDescriptor(process.env,'C'); Reflect.ownKeys(process.env)";
  execFileSync(process.execPath, ['--import', join(import.meta.dirname, 'env-trace-hook.ts'), '-e', src], {
    env: { SISO_ENV_TRACE_FILE: file, A: 'never-emit', D: 'never-emit', TZ: 'UTC' },
  });
  const text = readFileSync(file, 'utf8'), keys = parseJson(text);
  assert.ok(Array.isArray(keys));
  const names = keys.map(String);
  assert.deepEqual(names, [...new Set(names)].toSorted((a, b) => a < b ? -1 : 1));
  for (const k of ['A', 'B', 'C', 'D']) assert.ok(keys.includes(k));
  assert.doesNotMatch(text, /never-emit/);
});

test('a daemon may skip boot only with the exact signed service digest', async t => {
  const root = makeTmp(t, 'daemon'), dir = makeTmp(t, 'store'), file = 'unit.test.ts';
  put(root, { [file]: "import {test} from 'node:test'; test('ok',()=>{});" });
  put(dir, { signer: signer.signerJson });
  const store = localProofStore(dir);
  const ctx = manifestContext(root, trunk, day, service);
  const actions = { [file]: { ...pass, inputs: [spec('O', file, inputDigester(root))] } };
  assert.ok(await store.putManifest?.('trunk', signManifestV2(mintManifestV2(ctx, signer.kid, actions, Date.now()), key)));
  const prev = process.env['SISO_CI_SIGNER_PUB_FILE'];
  process.env['SISO_CI_SIGNER_PUB_FILE'] = join(dir, 'signer');
  const opts = { root, files: [file], proofStore: store, manifestId: 'trunk', trunkSha: trunk, todayUtc: day,
    mode: 'cached', trace: 'off', changed: false, base: 'HEAD', isolation: 'process', concurrency: 1, timeoutMs: 5000,
    serviceDaemon: 'missing-daemon' } as const;
  try {
    assert.equal((await runSuite({ ...opts, serviceDigest: service })).counts.cached, 1);
    await assert.rejects(runSuite(opts), /missing-daemon/);
    await assert.rejects(runSuite({ ...opts, serviceDigest: sha256('pg16:002') }), /missing-daemon/);
  } finally {
    if (prev === undefined) delete process.env['SISO_CI_SIGNER_PUB_FILE'];
    else process.env['SISO_CI_SIGNER_PUB_FILE'] = prev;
  }
});

test('one signed 1,000-action batch resolves each shared input once', t => {
  const root = makeTmp(t, 'batch');
  const digest = inputDigester(root), ctx = manifestContext(root, trunk, day);
  const inputs = Array.from({ length: 100 }, (_, i) => {
    const file = 'input' + i;
    put(root, { [file]: 'file-' + i });
    return spec('O', file, digest);
  });
  const actions = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => {
    const first = inputs[i % 100], second = inputs[(i + 1) % 100];
    assert.ok(first && second);
    return ['test-' + i, { ...pass, inputs: [first, second] }];
  }));
  const raw = signManifestV2(mintManifestV2(ctx, signer.kid, actions, now), key);
  let reads = 0;
  const start = performance.now();
  const result = verifyManifestV2(raw, signer, ctx, now, i => { reads++; return digest(i); });
  const elapsed = performance.now() - start;
  assert.equal(reads, 100);
  assert.equal(result?.hits.length, 1000);
  assert.deepEqual(result?.misses, []);
  t.diagnostic('1,000 actions, 100 files, one Ed25519 verification in ' + elapsed.toFixed(3) + ' ms');
});

test('a signed table cannot substitute another action hash or discard a traced directory input', t => {
  const root = makeTmp(t, 'proof-binding'), digest = inputDigester(root);
  put(root, { 'test.ts': 'source', 'data/a': 'a' });
  const ctx = manifestContext(root, trunk, day);
  const inputs = [spec('O', 'test.ts', digest), spec('D', 'data', digest)];
  const m = mintManifestV2(ctx, signer.kid, { unit: { ...pass, inputs } }, now);
  const unit = m.actions['unit'];
  assert.ok(unit);
  for (const change of [{ inputHash: sha256('stale') }, { inputIds: [0] }, { inputIds: [1, 1] }]) {
    const bad = signManifestV2({ ...m, actions: { unit: { ...unit, ...change } } }, key);
    assert.equal(verifyManifestV2(bad, signer, ctx, now, digest), null);
  }
});

test('manifestContext with an explicit runner matches the default byte-for-byte', (t) => {
  const root = makeTmp(t, 'explicit-runner');
  put(root, { 'rules.json': '{}' });
  const runner = runnerHash(import.meta.dirname);
  const implicit = manifestContext(root, trunk, day, service, 'trunk');
  const explicit = manifestContext(root, trunk, day, service, 'trunk', runner);
  assert.equal(JSON.stringify(explicit), JSON.stringify(implicit));
  const other = manifestContext(root, trunk, day, service, 'trunk', sha256('other-runner'));
  assert.notEqual(other.policyHash, implicit.policyHash);
});
