import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { parseJson } from '../contract/contract.api.ts';
import { keygenCiSigner, manifestContext, mintManifestV2, signManifestV2 } from '../testloop/index.ts';
import { manifestMain } from './manifest.api.ts';

test('manifest verifier binds the requested ID, date, signer and trunk before selecting actions', async t => {
  const repo = makeTmp(t, 'batch');
  const signer = keygenCiSigner(), sha = 'a'.repeat(40), day = new Date().toISOString().slice(0, 10);
  const ctx = manifestContext(repo, sha, day, undefined, 'unit');
  const row = { result: 'pass', ms: 2, inputs: [{ kind: 'S', pathOrKey: 'optional', digest: 'missing' }] } as const;
  const batch = mintManifestV2(ctx, signer.kid, { build: row }, Date.now());
  put(repo, { pub: signer.signerJson, batch: signManifestV2(batch, createPrivateKey(signer.privatePem)).toString() });
  const args = ['--manifest', join(repo, 'batch'), '--signer-pub', join(repo, 'pub')];
  let text = '';
  const run = (...argv: string[]) => manifestMain('verify', argv, repo, { SISO_CI_TRUNK_SHA: sha }, s => { text = s; });
  assert.equal(await run(...args, '--id', 'unit', 'build', 'other'), 0);
  assert.deepEqual(parseJson(text), { hits: ['build'], misses: ['other'] });
  assert.equal(await run(...args), 1);
  assert.deepEqual(parseJson(text), { ok: false, reason: 'invalid manifest or context' });
  await assert.rejects(run(...args, '--today', 'invalid'), /expected --today/);
  await assert.rejects(run(...args, '--trunk-sha', 'bad'), /invalid trunk/);
  await assert.rejects(run('--signer-pub', join(repo, 'pub')), /verify needs/);
});

test('local trunk proof signs a traced test and reads the signed batch back in a disposable repository', async t => {
  const repo = makeTmp(t, 'trunk'), keys = makeTmp(t, 'keys'), signer = keygenCiSigner('local-test');
  const file = 'unit.test.ts', manifest = join(repo, '.out', 'ci-manifest.json');
  put(keys, { key: signer.privatePem, pub: signer.signerJson });
  put(repo, {
    'service.mjs': 'console.log(JSON.stringify({socket:"ready"}));',
    [file]: "import { test } from 'node:test'; test('service', () => { if (process.env.TEST_SOCKET !== 'ready') throw Error('missing socket'); });",
  });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', file, 'service.mjs');
  git('-c', 'user.name=siso-bedrock', '-c', 'user.email=bedrock@localhost.invalid', 'commit', '-qm', 'test');
  const sha = git('rev-parse', 'HEAD');
  const env = { PATH: process.env['PATH'], TZ: 'UTC' };
  const script = `import { manifestMain } from ${JSON.stringify(new URL('./manifest.api.ts', import.meta.url).href)};
    const status = await manifestMain('prove-trunk', process.argv.slice(1), process.cwd(), process.env, s => process.stdout.write(s));
    if (status !== 0) throw Error("proof did not return success");`;
  const prove = (...args: string[]) => execFileSync(process.execPath, ['--input-type=module', '-e', script, '--', ...args], {
    cwd: repo, env, encoding: 'utf8', stdio: 'pipe',
  });
  await assert.rejects(manifestMain('prove-trunk', [], repo, { GITHUB_SHA: '0'.repeat(40) }, () => {}), /invalid trunk/);
  const signing = ['--signing-key-file', join(keys, 'key'), '--kid', signer.kid];
  assert.throws(() => prove('--service-daemon', 'missing', file), /missing trunk signing key/);
  assert.throws(() => prove(...signing, '--service-daemon', 'missing', file), /daemon proofs need/);
  const service = ['--service-digest', 'a'.repeat(64), '--service-daemon', 'service.mjs', '--service-env', 'TEST_SOCKET'];
  if (process.platform !== 'linux') {
    assert.throws(() => prove(...signing, ...service, file), /no shareable|trac|Linux/);
    return;
  }
  const output = prove(...signing, ...service, file);
  assert.deepEqual(parseJson(output), { manifest, signed: 1, unshared: [] });
  let text = '';
  const verify = () => manifestMain('verify', [...service, '--manifest', manifest, '--signer-pub', join(keys, 'pub'), '--trunk-sha', sha],
    repo, {}, s => { text = s; });
  assert.equal(await verify(), 0);
  assert.deepEqual(parseJson(text), { hits: [file], misses: [] });
  put(repo, { [file]: 'throw new Error("changed");' });
  assert.equal(await verify(), 0);
  assert.deepEqual(parseJson(text), { hits: [], misses: [file] });
});
