import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { keygenCiSigner } from './proof-envelope.ts';
import { signManifest, verifyManifest, CI_MANIFEST_SCHEMA } from './manifest.ts';

test('one pinned signature binds schema, manifest id, signer, action names, inputs, results and timings', () => {
  const signer = keygenCiSigner(), key = createPrivateKey(signer.privatePem);
  const inputHash = 'a'.repeat(64), other = 'b'.repeat(64);
  const pass = { inputHash, result: 'pass', ms: 0 } as const;
  const raw = signManifest('trunk', signer.kid, { build: pass, red: { ...pass, result: 'fail' } }, key);
  assert.equal(CI_MANIFEST_SCHEMA, 'siso.ci-manifest/1');
  const lookup = verifyManifest(raw, 'trunk', signer);
  assert.ok(lookup);
  assert.ok(lookup('build', inputHash));
  for (const name of ['red', 'missing', '__proto__', 'constructor']) assert.equal(lookup(name, inputHash), false);
  assert.equal(lookup('build', other), false);
  assert.equal(verifyManifest(raw, 'branch', signer), null);
  assert.equal(verifyManifest(raw, 'trunk', keygenCiSigner()), null);
  assert.equal(verifyManifest(raw, 'trunk', { ...signer, kid: 'other' }), null);
  for (const [before, after] of [[inputHash, other], ['build', 'lint'], ['fail', 'pass'], ['"ms":0', '"ms":1'],
    [CI_MANIFEST_SCHEMA, 'siso.ci-manifest/2'], ['"sig":"', '"sig":"x']] as const) {
    const changed = Buffer.from(raw.toString().replace(before, after));
    assert.notDeepEqual(raw, changed);
    assert.equal(verifyManifest(changed, 'trunk', signer), null);
  }
  for (const bad of ['null', '[]', '{}', 'bad']) assert.equal(verifyManifest(Buffer.from(bad), 'trunk', signer), null);
  for (const bad of [{ ...pass, ms: -1 }, { ...pass, inputHash: 'invalid' }, { ...pass, ms: NaN }]) {
    assert.equal(verifyManifest(signManifest('trunk', signer.kid, { bad }, key), 'trunk', signer), null);
  }
  const otherType = generateKeyPairSync('ed448');
  assert.throws(() => signManifest('trunk', signer.kid, {}, otherType.privateKey), /Ed25519/);
  assert.equal(verifyManifest(raw, 'trunk', { ...signer, publicKey: otherType.publicKey }), null);
});
