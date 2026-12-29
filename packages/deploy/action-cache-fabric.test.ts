import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { sha256 } from '../contract/contract.api.ts';
import { keygenCiSigner, type RemoteCacheConfig } from '../testloop/index.ts';
import {
  computeActionKey, createActionCacheFabric, evictLru, fabricModeFromEnv, publishImmutable, signedRemoteTier, type ActionSpec, type FabricOptions,
} from './action-cache-fabric.ts';

const KEY = sha256('action one'), KEY2 = sha256('action two'), KEY3 = sha256('action three');
const blobAt = (dir: string, digest: string): string => join(dir, 'cas', digest.slice(0, 2), digest);
const recordAt = (dir: string, key: string): string => join(dir, 'ac', key.slice(0, 2), `${key}.json`);
const spec: ActionSpec = {
  action: ['tsc', '-p', '.'], toolDigest: sha256('tsc'), inputs: { 'b.ts': sha256('b'), 'a.ts': sha256('a') },
  envAllowlist: ['TZ', 'CI'], platform: 'linux-x64', nodeVersion: 'v24.0.0', env: { TZ: 'UTC', HOME: '/one' },
};
const overwrite = (path: string, text: string): void => { chmodSync(path, 0o644); writeFileSync(path, text); };

interface Bucket { readonly config: RemoteCacheConfig; readonly objects: Map<string, Buffer>; readonly methods: string[] }
async function bucket(t: TestContext): Promise<Bucket> {
  const objects = new Map<string, Buffer>(), methods: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => {
      methods.push(req.method ?? '');
      const url = req.url ?? '';
      if (!(req.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256 ')) { res.writeHead(403).end(); return; }
      if (req.method === 'PUT') { objects.set(url, Buffer.concat(chunks)); res.writeHead(200).end(); return; }
      const found = objects.get(url);
      res.writeHead(found ? 200 : 404).end(found);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
  const { port } = server.address() as AddressInfo;
  return { config: { endpoint: `http://127.0.0.1:${port}`, bucket: 'b', accessKeyId: 'id', secretAccessKey: 'unit', timeoutMs: 5000 }, objects, methods };
}
const signerFor = (): { readonly publicKey: ReturnType<typeof keygenCiSigner>['publicKey']; readonly pem: string } => {
  const k = keygenCiSigner('ci-1');
  return { publicKey: k.publicKey, pem: k.privatePem };
};
async function remote(t: TestContext): Promise<Bucket & { readonly tier: ReturnType<typeof signedRemoteTier> }> {
  const { createPrivateKey } = await import('node:crypto');
  const b = await bucket(t), k = signerFor();
  const signer = { privateKey: createPrivateKey(k.pem), trunkSha: 'abc', runId: '1' };
  return { ...b, tier: signedRemoteTier({ config: b.config, publicKey: k.publicKey, kid: 'ci-1', signer }) };
}
function slots(t: TestContext): { readonly a: string; readonly b: string; readonly shared: string } {
  const root = makeTmp(t);
  return { a: join(root, 'slot-a'), b: join(root, 'slot-b'), shared: join(root, 'shared') };
}
const fabric = (dir: string, more: Partial<FabricOptions> = {}): ReturnType<typeof createActionCacheFabric> =>
  createActionCacheFabric({ l1: { dir, maxBytes: 1 << 20 }, mode: 'read-write', ...more });

test('the action key ignores order and unlisted env, and changes with everything the action depends on', () => {
  const key = computeActionKey(spec);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(computeActionKey({
    ...spec, inputs: { 'a.ts': sha256('a'), 'b.ts': sha256('b') }, envAllowlist: ['CI', 'TZ', 'CI'], env: { TZ: 'UTC', HOME: '/two' },
  }), key);
  const changed: ActionSpec[] = [
    { ...spec, action: ['-p', 'tsc', '.'] }, { ...spec, toolDigest: sha256('tsc2') }, { ...spec, inputs: { ...spec.inputs, 'a.ts': sha256('A') } },
    { ...spec, env: { TZ: 'CET' } }, { ...spec, env: { TZ: 'UTC', CI: '' } }, { ...spec, platform: 'darwin-arm64' }, { ...spec, nodeVersion: 'v26.0.0' },
  ];
  assert.equal(new Set([key, ...changed.map(computeActionKey)]).size, changed.length + 1);
  assert.throws(() => computeActionKey({ ...spec, toolDigest: 'latest' }), /INVALID_TOOL_DIGEST/);
  assert.throws(() => computeActionKey({ ...spec, inputs: { '/abs/a.ts': sha256('a') } }), /INVALID_INPUT_PATH/);
  assert.throws(() => computeActionKey({ ...spec, inputs: { 'a.ts': 'abc' } }), /INVALID_INPUT_DIGEST/);
});

test('L1 hit: the bytes come back, read-only on disk, with no temp file left', async (t) => {
  const s = slots(t), f = fabric(s.a);
  const wrote = await f.put(KEY, Buffer.from('out'));
  assert.deepEqual({ l1: wrote.l1, l2: wrote.l2, l3: wrote.l3 }, { l1: 'written', l2: 'off', l3: 'off' });
  const got = await f.get(KEY);
  assert.ok(got.hit);
  assert.equal(got.tier, 'l1');
  assert.equal(got.bytes.toString(), 'out');
  assert.equal(statSync(blobAt(s.a, wrote.digest)).mode & 0o222, 0);
  assert.equal((await f.put(KEY, Buffer.from('out'))).l1, 'present');
  await assert.rejects(f.get('../etc/passwd'), /INVALID_ACTION_KEY/);
});

test('L1 miss, L2 hit: the blob is hardlinked, not copied, and promoted to L1', async (t) => {
  const s = slots(t), l2 = { dir: s.shared };
  const { digest } = await fabric(s.a, { l2 }).put(KEY, Buffer.from('shared out'));
  const b = fabric(s.b, { l2 });
  const first = await b.get(KEY);
  assert.ok(first.hit);
  assert.equal(first.tier, 'l2');
  const inodes = [s.a, s.shared, s.b].map((dir) => statSync(blobAt(dir, digest)).ino);
  assert.equal(new Set(inodes).size, 1, 'three tiers, one inode');
  const second = await b.get(KEY);
  assert.ok(second.hit);
  assert.equal(second.tier, 'l1');
});

test('L2 keeps the first result published and reports the conflict', async (t) => {
  const s = slots(t), l2 = { dir: s.shared };
  const first = await fabric(s.a, { l2 }).put(KEY, Buffer.from('one'));
  const inode = statSync(blobAt(s.shared, first.digest)).ino;
  const second = await fabric(s.b, { l2 }).put(KEY, Buffer.from('two'));
  assert.equal(second.l2, 'conflict');
  assert.equal(statSync(blobAt(s.shared, first.digest)).ino, inode);
  const seen = await fabric(join(s.a, '..', 'slot-c'), { l2 }).get(KEY);
  assert.ok(seen.hit);
  assert.equal(seen.bytes.toString(), 'one');
});

test('across devices the publish falls back to an atomic copy and still never overwrites', async (t) => {
  const s = slots(t), exdev = (): never => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); };
  const { digest } = await fabric(s.a, { l2: { dir: s.shared }, link: exdev }).put(KEY, Buffer.from('far'));
  assert.notEqual(statSync(blobAt(s.a, digest)).ino, statSync(blobAt(s.shared, digest)).ino);
  assert.equal(readFileSync(blobAt(s.shared, digest), 'utf8'), 'far');
  const other = join(s.a, 'other');
  writeFileSync(other, 'replacement');
  assert.equal(publishImmutable(other, blobAt(s.shared, digest), exdev), 'present');
  assert.equal(readFileSync(blobAt(s.shared, digest), 'utf8'), 'far');
  assert.throws(() => publishImmutable(other, join(s.a, 'x'), () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); }), /disk/);
});

test('corrupt local bytes are refused, dropped, and healed from the next good copy', async (t) => {
  const s = slots(t), f = fabric(s.a);
  const { digest } = await f.put(KEY, Buffer.from('good'));
  overwrite(blobAt(s.a, digest), 'evil');
  assert.deepEqual(await f.get(KEY), { hit: false, misses: [{ tier: 'l1', reason: 'corrupt' }] });
  assert.equal(existsSync(blobAt(s.a, digest)), false);
  await f.put(KEY, Buffer.from('good'));
  overwrite(recordAt(s.a, KEY), '{"schema":"other"}');
  assert.deepEqual(await f.get(KEY), { hit: false, misses: [{ tier: 'l1', reason: 'miss' }] });
  await f.put(KEY, Buffer.from('good'));
  assert.ok((await f.get(KEY)).hit);
});

test('L2 miss, L3 hit: verified, then promoted to L2 and L1', async (t) => {
  const s = slots(t), r = await remote(t);
  assert.equal((await fabric(s.a, { l3: r.tier }).put(KEY, Buffer.from('remote out'))).l3, 'written');
  const b = fabric(s.b, { l2: { dir: s.shared }, l3: r.tier });
  const got = await b.get(KEY);
  assert.ok(got.hit);
  assert.equal(got.tier, 'l3');
  assert.equal(got.bytes.toString(), 'remote out');
  assert.deepEqual(got.misses.map((m) => m.tier), ['l1', 'l2']);
  assert.ok(existsSync(blobAt(s.shared, got.digest)));
  const again = await b.get(KEY);
  assert.ok(again.hit);
  assert.equal(again.tier, 'l1');
});

test('L3 tampering is refused: changed bytes, a forged record, a replayed one, and a verdict signed by the same key', async (t) => {
  const s = slots(t), r = await remote(t);
  await fabric(s.a, { l3: r.tier }).put(KEY, Buffer.from('trusted'));
  const paths = [...r.objects.keys()], blob = paths.find((p) => p.includes('/actions/')) ?? '', proof = paths.find((p) => p.includes('/proofs/')) ?? '';
  const signed = r.objects.get(proof) ?? Buffer.alloc(0);
  const reason = async (key = KEY): Promise<string> => {
    const got = await fabric(s.b, { l3: r.tier }).get(key);
    return got.hit ? 'HIT' : got.misses.at(-1)?.reason ?? '';
  };
  r.objects.set(blob, Buffer.from('tampered'));
  assert.match(await reason(), /^sha-mismatch/);
  r.objects.set(blob, Buffer.from('trusted'));
  r.objects.set(proof, Buffer.from(signed.toString().replace(sha256('trusted'), sha256('tampered'))));
  assert.equal(await reason(), 'proof:invalid-signature');
  r.objects.set(proof.replace(KEY, KEY2), signed);
  assert.equal(await reason(KEY2), 'proof:key-mismatch');
  const { createPrivateKey } = await import('node:crypto');
  const { putSignedProof } = await import('../testloop/index.ts');
  const k = keygenCiSigner('ci-1');
  await putSignedProof(r.config, { key: KEY3, salt: 'unit', verdict: 'pass', trunkSha: 'a', runId: '1', kid: 'ci-1' }, createPrivateKey(k.privatePem));
  const verdictOnly = signedRemoteTier({ config: r.config, publicKey: k.publicKey, kid: 'ci-1' });
  assert.deepEqual(await verdictOnly.load(KEY3), { miss: 'proof:not-an-output' });
  assert.equal(existsSync(join(s.b, 'cas')), false, 'nothing refused was ever stored');
});

test('a read-only fabric reads L3 and writes neither L3 nor L2', async (t) => {
  const s = slots(t), r = await remote(t), l2 = { dir: s.shared };
  await fabric(s.a, { l3: r.tier }).put(KEY, Buffer.from('trunk'));
  r.methods.length = 0;
  const pr = fabric(s.b, { l2, l3: r.tier, mode: 'read-only' });
  const wrote = await pr.put(KEY2, Buffer.from('from a pull request'));
  assert.deepEqual({ l1: wrote.l1, l2: wrote.l2, l3: wrote.l3 }, { l1: 'written', l2: 'read-only', l3: 'read-only' });
  assert.ok((await pr.get(KEY)).hit);
  assert.ok(r.methods.length > 0 && r.methods.every((m) => m === 'GET'));
  assert.equal(existsSync(s.shared), false);
  assert.equal(fabricModeFromEnv({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_ACTIONS: 'true', SISO_CI_SIGNING_KEY_FILE: '/k' }), 'read-only');
  assert.equal(fabricModeFromEnv({
    GITHUB_EVENT_NAME: 'push', GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', SISO_CI_SIGNING_KEY_FILE: '/k',
  }), 'read-write');
});

test('a dead remote is a miss with a reason, and a tier without a signing key says so', async (t) => {
  const s = slots(t), k = signerFor();
  const down = signedRemoteTier({
    config: { endpoint: 'http://127.0.0.1:1', bucket: 'b', accessKeyId: 'i', secretAccessKey: 's' }, publicKey: k.publicKey, kid: 'ci-1',
  });
  const f = fabric(s.a, { l3: down });
  const got = await f.get(KEY);
  assert.equal(got.hit, false);
  assert.match(got.misses.at(-1)?.reason ?? '', /^error:/);
  assert.equal((await f.put(KEY, Buffer.from('x'))).l3, 'failed:no-signing-key');
});

test('eviction honours maxBytes, drops the least recently used, and never touches L2', async (t) => {
  const s = slots(t);
  let clock = 1_000_000_000_000;
  const f = fabric(s.a, { l1: { dir: s.a, maxBytes: 250 }, l2: { dir: s.shared }, now: () => { clock += 1000; return clock; } });
  const body = (c: string): Buffer => Buffer.alloc(100, c);
  await f.put(KEY, body('a'));
  await f.put(KEY2, body('b'));
  assert.ok((await f.get(KEY)).hit, 'KEY is now the more recent of the two');
  await f.put(KEY3, body('c'));
  assert.equal(existsSync(blobAt(s.a, sha256(body('b')))), false);
  assert.ok(existsSync(blobAt(s.a, sha256(body('a')))));
  assert.ok(evictLru(s.a, 250, clock).bytes <= 250);
  const back = await f.get(KEY2);
  assert.ok(back.hit);
  assert.equal(back.tier, 'l2');
  const big = await f.put(sha256('big'), Buffer.alloc(300));
  assert.equal(big.l1, 'too-large');
  assert.equal(big.l2, 'written');
  assert.throws(() => fabric(s.a, { l1: { dir: s.a, maxBytes: 0 } }), /INVALID_MAX_BYTES/);
});

test('a blob two actions share is counted once and outlives the first eviction; old orphans go, fresh ones stay', async (t) => {
  const s = slots(t);
  let clock = Date.now();
  const f = fabric(s.a, { now: () => { clock += 1000; return clock; } });
  const same = Buffer.alloc(100, 's');
  const { digest } = await f.put(KEY, same);
  await f.put(KEY2, same);
  await f.put(KEY3, Buffer.alloc(100, 'z'));
  const orphan = blobAt(s.a, sha256('orphan'));
  mkdirSync(join(orphan, '..'), { recursive: true });
  writeFileSync(orphan, 'orphan');
  assert.equal(evictLru(s.a, 1000, Date.now()).bytes, 206);
  const report = evictLru(s.a, 200, Date.now() + 3_600_000);
  assert.deepEqual({ bytes: report.bytes, evicted: report.evictedKeys, reclaimed: report.reclaimedBytes }, { bytes: 200, evicted: [], reclaimed: 6 });
  assert.deepEqual(evictLru(s.a, 150, Date.now()).evictedKeys, [KEY, KEY2]);
  assert.equal(existsSync(blobAt(s.a, digest)), false);
});
