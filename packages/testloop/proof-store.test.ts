import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { keygenCiSigner } from './proof-envelope.ts';
import { localProofStore, proofReader, publishGreens, r2ProofStore, readProofStore, type ProofStore } from './proof-store.ts';
import { runSuite } from './suite.ts';
import { sha256 } from './state.ts';

test('local CAS accepts the size boundaries, refuses traversal, links, FIFOs, oversized reads and unsafe directories', async (t) => {
  const root = makeTmp(t, 'local'), dir = join(root, 'objects'), store = localProofStore(dir);
  assert.equal(readProofStore({}), null);
  assert.ok(readProofStore({ SISO_CI_TRUNK_CAS_DIR: dir }));
  assert.equal(await store.get('absent'), null);
  const data = Buffer.alloc(4096, 1), batch = Buffer.alloc(4 * 1024 * 1024, 2);
  assert.ok(await store.put('key', data));
  assert.deepEqual(await store.get('key'), data);
  assert.ok(await store.putManifest?.('trunk', batch));
  assert.deepEqual(await store.getManifest?.('trunk'), batch);
  assert.equal(await store.put('manifest-trunk', data), false);
  assert.equal(await store.get('manifest-trunk'), null);
  assert.equal(await store.put('too-big', batch), false);
  assert.equal(await store.putManifest?.('trunk', Buffer.alloc(batch.length + 1)), false);
  writeFileSync(join(dir, 'too-big'), Buffer.alloc(data.length + 1));
  writeFileSync(join(dir, 'manifest-huge'), Buffer.alloc(batch.length + 1));
  assert.equal(await store.getManifest?.('huge'), null);
  assert.equal(await store.put('../escape', data), false);
  mkdirSync(join(dir, 'folder'));
  symlinkSync(join(dir, 'key'), join(dir, 'link'));
  symlinkSync(dir, join(root, 'alias'));
  assert.equal(await localProofStore(join(root, 'alias')).get('key'), null);
  execFileSync('mkfifo', [join(dir, 'pipe')]);
  for (const key of ['../escape', 'link', 'pipe', 'folder', 'too-big']) assert.equal(await store.get(key), null, key);
  for (const mode of [0o720, 0o702]) {
    chmodSync(dir, mode);
    assert.equal(await store.get('key'), null);
    assert.equal(await store.getManifest?.('trunk'), null);
    assert.equal(await store.put('key', data), false);
  }
});

test('both backends require trunk authority and read signed singles or a batch, including misses and corrupt objects', async (t) => {
  const dir = makeTmp(t, 'trust'), signer = keygenCiSigner(), key = sha256('input');
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_ACTIONS: 'true', SISO_CI_SIGNING_KEY_FILE: join(dir, 'private') };
  put(dir, { private: signer.privatePem });
  const greens = [{ actionId: 'unit', key, salt: 'salt', ms: 42 }];
  const objects = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const path = req.url ?? '', bytes: Buffer[] = [];
    req.on('data', (b: Buffer) => bytes.push(b));
    req.on('end', () => {
      if (req.method === 'PUT') objects.set(path, Buffer.concat(bytes));
      res.statusCode = objects.has(path) ? 200 : 404;
      res.end(objects.get(path));
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const endpoint = `http://127.0.0.1:${addr.port}`;
  const r2 = r2ProofStore({ endpoint, bucket: 'demo', accessKeyId: 'id', secretAccessKey: 'fixture' });
  for (const store of [r2, localProofStore(dir)]) {
    assert.equal(await publishGreens(store, greens, 'trunk', { ...env, GITHUB_EVENT_NAME: 'pull_request' }), false);
    assert.equal(await publishGreens(store, [], 'trunk', env), false);
    assert.equal(await (await proofReader(store, signer))('unit', key), false);
    assert.ok(await publishGreens(store, greens, undefined, env));
    assert.ok(await (await proofReader(store, signer))('unit', key));
    assert.ok(await publishGreens(store, greens, 'trunk', env));
    const lookup = await proofReader(store, signer, 'trunk');
    assert.ok(await lookup('unit', key));
    assert.equal(await lookup('missing', key), false);
    assert.equal(await lookup('unit', sha256('changed')), false);
    assert.ok(await store.putManifest?.('trunk', Buffer.from('corrupted')));
    assert.equal(await (await proofReader(store, signer, 'trunk'))('unit', key), false);
    assert.equal(await (await proofReader(store, keygenCiSigner()))('unit', key), false);
  }
  assert.ok(objects.has('/demo/bedrock-cache/manifests/trunk'));
  assert.ok(objects.has(`/demo/bedrock-cache/proofs/${key}`));
  objects.set('/demo/bedrock-cache/proofs/oversized', Buffer.alloc(4097));
  assert.equal(await r2.get('oversized'), null);
  const fail = async (): Promise<never> => { throw new Error('offline'); };
  const down: ProofStore = { get: fail, put: fail, getManifest: fail };
  assert.equal(await (await proofReader(down, signer))('unit', key), false);
  assert.equal(await (await proofReader(down, signer, 'trunk'))('unit', key), false);
});

test('fresh suites share a local manifest, recheck edited inputs and run opaque or volatile consumers every checkout', async (t) => {
  const dir = makeTmp(t, 'share'), signer = keygenCiSigner(), cas = join(dir, 'objects');
  put(dir, { private: signer.privatePem, public: signer.signerJson });
  const config = {
    GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_ACTIONS: 'true', SISO_CI_SIGNER_KID: signer.kid,
    SISO_CI_TRUNK_CAS_DIR: cas, SISO_CI_SIGNING_KEY_FILE: join(dir, 'private'), SISO_CI_SIGNER_PUB_FILE: join(dir, 'public'),
    SISO_CI_TRUNK_SHA: 'a'.repeat(40), GITHUB_SHA: 'a'.repeat(40), SISO_CI_MANIFEST_ID: 'suite', SISO_CI_PROOF_WRITE: '1', SISO_CI_TRUNK_REF: 'refs/heads/main',
  };
  const before = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(config)) {
      const v = before[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  Object.assign(process.env, config);
  const run = async (value: number) => {
    const root = makeTmp(t, 'independent');
    const unit = "import { test } from 'node:test'; import assert from 'node:assert/strict';";
    put(root, {
      'test/pure.test.ts': `${unit} import { n } from '../n.ts'; test('pure', () => assert.equal(n, 1));`,
      'n.ts': `export const n = ${value};`,
      'test/opaque.test.ts': `${unit} const { TZ } = process.env; test('env', () => assert.equal(TZ, 'UTC'));`,
      'test/volatile.test.ts': `${unit} test('branch', () => assert.equal(typeof process.env.GITHUB_REF, 'string'));`,
    });
    return runSuite({ root, mode: 'cached', changed: false, base: 'HEAD', concurrency: 2, timeoutMs: 10_000, isolation: 'process', trace: 'off' });
  };
  const first = await run(1);
  assert.equal(first.counts.pass, 3);
  const file = join(cas, 'manifest-suite'), original = readFileSync(file);
  assert.ok(original.includes('siso.ci-manifest/2'));
  assert.ok(original.includes(sha256('test/pure.test.ts')));
  assert.ok(!original.includes(sha256('test/opaque.test.ts')));
  assert.ok(!original.includes(sha256('test/volatile.test.ts')));
  process.env['GITHUB_EVENT_NAME'] = 'pull_request';
  const fresh = await run(1);
  assert.equal(fresh.counts.cached, 1);
  assert.equal(fresh.counts.ran, 2);
  assert.equal((await run(2)).counts.fail, 1);
  assert.deepEqual(readFileSync(file), original);

  // A GitHub SHA, a local proof store and multiple files do not opt into manifest sync.
  delete process.env['SISO_CI_TRUNK_SHA'];
  delete process.env['SISO_CI_MANIFEST_ID'];
  process.env['GITHUB_EVENT_NAME'] = 'push';
  assert.equal((await run(1)).counts.ran, 3);
  assert.equal(await localProofStore(cas).getManifest?.('trunk'), null);
  process.env['GITHUB_EVENT_NAME'] = 'pull_request';
  assert.equal((await run(1)).counts.cached, 1, 'a fresh checkout can read the single proof');
});
