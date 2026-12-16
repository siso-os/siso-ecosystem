// Direct unit + security tests for Ed25519-signed CI proof envelopes and F05 PR read-only trust boundary.
import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  canPublishProof,
  CI_PROOF_SCHEMA,
  CI_SIGNER_SCHEMA,
  keygenCiSigner,
  readCiSigner,
  readCiSigningKey,
  signProofEnvelope,
  verifyProofEnvelope,
} from './proof-envelope.ts';
import { getSignedProof, putSignedProof, type RemoteCacheConfig } from './remote-cache.ts';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

test('keygenCiSigner, readCiSigner, readCiSigningKey round-trip and reject invalid files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-signer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pair = keygenCiSigner('ci-k1');
  const pubFile = join(dir, 'ci-signer.json');
  const privFile = join(dir, 'ci-key.pem');
  writeFileSync(pubFile, pair.signerJson, 'utf8');
  writeFileSync(privFile, pair.privatePem, 'utf8');

  const signer = readCiSigner(pubFile);
  assert.ok(signer && signer.kid === 'ci-k1');
  assert.equal(readCiSigner(''), null);
  assert.equal(readCiSigner(join(dir, 'missing.json')), null);

  writeFileSync(join(dir, 'bad-json.json'), '{not-json');
  assert.equal(readCiSigner(join(dir, 'bad-json.json')), null);
  writeFileSync(join(dir, 'null.json'), 'null');
  assert.equal(readCiSigner(join(dir, 'null.json')), null);
  writeFileSync(join(dir, 'bad-schema.json'), JSON.stringify({ schema: 'wrong', alg: 'ed25519', kid: 'k', publicKey: 'x' }));
  assert.equal(readCiSigner(join(dir, 'bad-schema.json')), null);
  writeFileSync(join(dir, 'bad-alg.json'), JSON.stringify({ schema: CI_SIGNER_SCHEMA, alg: 'rsa', kid: 'k', publicKey: 'x' }));
  assert.equal(readCiSigner(join(dir, 'bad-alg.json')), null);
  writeFileSync(join(dir, 'empty-kid.json'), JSON.stringify({ schema: CI_SIGNER_SCHEMA, alg: 'ed25519', kid: '  ', publicKey: 'x' }));
  assert.equal(readCiSigner(join(dir, 'empty-kid.json')), null);
  writeFileSync(join(dir, 'empty-pub.json'), JSON.stringify({ schema: CI_SIGNER_SCHEMA, alg: 'ed25519', kid: 'k', publicKey: '' }));
  assert.equal(readCiSigner(join(dir, 'empty-pub.json')), null);
  writeFileSync(join(dir, 'bad-pub.json'), JSON.stringify({ schema: CI_SIGNER_SCHEMA, alg: 'ed25519', kid: 'k', publicKey: 'not-der' }));
  assert.equal(readCiSigner(join(dir, 'bad-pub.json')), null);

  assert.equal(readCiSigningKey({}), null);
  const loaded = readCiSigningKey({ SISO_CI_SIGNING_KEY_FILE: privFile });
  assert.ok(loaded && loaded.asymmetricKeyType === 'ed25519');

  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaFile = join(dir, 'rsa.pem');
  writeFileSync(rsaFile, rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
  assert.throws(() => readCiSigningKey({ SISO_CI_SIGNING_KEY_FILE: rsaFile }), /Ed25519/);
});

test('canPublishProof enforces F05 PR read-only and trunk-only signing rules', () => {
  assert.deepEqual(canPublishProof({ GITHUB_EVENT_NAME: 'pull_request', SISO_CI_SIGNING_KEY_FILE: '/k' }), { allowed: false, reason: 'pr-event-readonly' });
  assert.deepEqual(
    canPublishProof({ GITHUB_EVENT_NAME: 'pull_request_target', SISO_CI_SIGNING_KEY_FILE: '/k' }),
    { allowed: false, reason: 'pr-event-readonly' },
  );
  assert.deepEqual(canPublishProof({ SISO_CI_PROOF_WRITE: '0', SISO_CI_SIGNING_KEY_FILE: '/k' }), { allowed: false, reason: 'write-disabled' });
  assert.deepEqual(canPublishProof({ SISO_CI_PROOF_WRITE: 'false', SISO_CI_SIGNING_KEY_FILE: '/k' }), { allowed: false, reason: 'write-disabled' });
  assert.deepEqual(canPublishProof({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }), { allowed: false, reason: 'no-signing-key' });
  const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', SISO_CI_SIGNING_KEY_FILE: '/k' };
  assert.deepEqual(canPublishProof(env), { allowed: true, reason: 'trunk-signed' });
  assert.equal(canPublishProof({ ...env, GITHUB_EVENT_NAME: 'schedule' }).allowed, true);
  for (const name of ['workflow_run', 'issue_comment', 'pull_request_review', 'workflow_dispatch', '']) {
    assert.equal(canPublishProof({ ...env, GITHUB_EVENT_NAME: name }).allowed, false, name);
  }
  for (const ref of ['', 'refs/heads/master', 'refs/heads/feat/x']) {
    assert.deepEqual(canPublishProof({ ...env, GITHUB_REF: ref }), { allowed: false, reason: 'non-trunk-ref' });
  }
  assert.equal(canPublishProof({ ...env, GITHUB_REF: '', SISO_CI_TRUNK_REF: '' }).allowed, false);
  assert.equal(canPublishProof({ ...env, GITHUB_ACTIONS: 'false' }).allowed, false);
  const trunk = 'refs/heads/trunk';
  assert.equal(canPublishProof({ ...env, SISO_CI_TRUNK_REF: trunk }).allowed, false);
  assert.equal(canPublishProof({ ...env, SISO_CI_TRUNK_REF: trunk, GITHUB_REF: trunk }).allowed, true);
});

test('signProofEnvelope and verifyProofEnvelope accept valid proofs and reject every forgery shape', () => {
  const pair = keygenCiSigner('ci-main');
  const other = keygenCiSigner('ci-other');
  const priv = createPrivateKey(pair.privatePem);
  const env = signProofEnvelope({ key: KEY_A, salt: 'salt-1', verdict: 'pass', trunkSha: 'abc123', runId: '42', kid: 'ci-main' }, priv);
  assert.equal(env.schema, CI_PROOF_SCHEMA);

  const ok = verifyProofEnvelope(JSON.stringify(env), KEY_A, pair.publicKey, 'ci-main');
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.envelope.key, KEY_A);
    assert.equal(ok.envelope.salt, 'salt-1');
    assert.equal(ok.envelope.trunkSha, 'abc123');
    assert.equal(ok.envelope.runId, '42');
    assert.equal(ok.envelope.kid, 'ci-main');
  }
  assert.equal(verifyProofEnvelope(Buffer.from(JSON.stringify(env)), KEY_A, pair.publicKey).ok, true);

  // Every forgery / corruption failure mode:
  assert.deepEqual(verifyProofEnvelope(JSON.stringify(env), 'not-hex', pair.publicKey), { ok: false, reason: 'invalid-expected-key' });
  assert.deepEqual(verifyProofEnvelope('not-json', KEY_A, pair.publicKey), { ok: false, reason: 'malformed-json' });
  assert.deepEqual(verifyProofEnvelope('null', KEY_A, pair.publicKey), { ok: false, reason: 'not-object' });
  assert.deepEqual(verifyProofEnvelope(JSON.stringify({ ...env, schema: 'old' }), KEY_A, pair.publicKey), { ok: false, reason: 'bad-schema-or-verdict' });
  assert.deepEqual(verifyProofEnvelope(JSON.stringify({ ...env, verdict: 'fail' }), KEY_A, pair.publicKey), { ok: false, reason: 'bad-schema-or-verdict' });
  assert.deepEqual(verifyProofEnvelope(JSON.stringify(env), KEY_B, pair.publicKey), { ok: false, reason: 'key-mismatch' });
  assert.deepEqual(verifyProofEnvelope(JSON.stringify(env), KEY_A, pair.publicKey, 'other-kid'), { ok: false, reason: 'kid-mismatch' });
  assert.deepEqual(verifyProofEnvelope(JSON.stringify({ ...env, sig: 'short' }), KEY_A, pair.publicKey), { ok: false, reason: 'bad-signature-format' });
  assert.deepEqual(verifyProofEnvelope(JSON.stringify({ ...env, trunkSha: 'forged' }), KEY_A, pair.publicKey), { ok: false, reason: 'invalid-signature' });
  assert.deepEqual(verifyProofEnvelope(JSON.stringify(env), KEY_A, other.publicKey), { ok: false, reason: 'invalid-signature' });
  assert.deepEqual(verifyProofEnvelope(Buffer.from(KEY_A), KEY_A, pair.publicKey), { ok: false, reason: 'malformed-json' });
});

test('putSignedProof and getSignedProof round-trip over HTTP and reject tampered/unsigned objects', async (t) => {
  const objects = new Map<string, Buffer>();
  let failStatus = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '/';
      if (req.method === 'PUT') {
        objects.set(path, Buffer.concat(chunks));
        res.statusCode = 200;
        res.end();
        return;
      }
      if (failStatus) { res.statusCode = failStatus; res.end(); return; }
      const hit = objects.get(path);
      res.statusCode = hit ? 200 : 404;
      res.end(hit ?? '');
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const cfg: RemoteCacheConfig = {
    endpoint: `http://127.0.0.1:${addr.port}`,
    bucket: 'b',
    prefix: 'p',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
  };
  const pair = keygenCiSigner('ci-http');
  const priv = createPrivateKey(pair.privatePem);
  const now = new Date(Date.UTC(2026, 11, 14));

  assert.deepEqual(await getSignedProof(cfg, KEY_A, pair.publicKey, 'ci-http', now), { hit: false, reason: 'miss' });
  const put = await putSignedProof(cfg, { key: KEY_A, salt: 's1', verdict: 'pass', trunkSha: 'sha1', runId: '7', kid: 'ci-http' }, priv, now);
  assert.deepEqual(put, { ok: true, status: 200 });
  assert.deepEqual(await getSignedProof(cfg, KEY_A, pair.publicKey, 'ci-http', now), { hit: true });

  // Tamper stored object with raw unsigned key (old F05 attack): MUST reject!
  objects.set(`/b/p/proofs/${KEY_A}`, Buffer.from(KEY_A));
  assert.deepEqual(await getSignedProof(cfg, KEY_A, pair.publicKey, 'ci-http', now), { hit: false, reason: 'malformed-json' });

  failStatus = 503;
  assert.deepEqual(await getSignedProof(cfg, KEY_A, pair.publicKey, 'ci-http', now), { hit: false, reason: 'http-503' });
});
