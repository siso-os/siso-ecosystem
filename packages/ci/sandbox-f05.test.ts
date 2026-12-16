import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { parseJson } from '../contract/contract.api.ts';
import { keygenCiSigner, manifestContext, mintManifestV2, signManifestV2 } from '../testloop/index.ts';
import { ciMain } from './cli.ts';
import { runCommand, workerEnv } from './engine.ts';

test('E1 workers inherit only warm paths and safe Node flags, reject private overrides', async t => {
  const base = { PATH: '/bin', NODE_COMPILE_CACHE: '/cache', NODE_OPTIONS: '--import=bad --no-warnings', RANDOM_VAR: 'x' };
  assert.deepEqual(workerEnv(base, {}), { TZ: 'UTC', PATH: '/bin', NODE_COMPILE_CACHE: '/cache', NODE_OPTIONS: '--no-warnings' });
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'AWS_REGION', 'GCP_PROJECT', 'SISO_CI_SIGNING_FILE', 'SISO_R2_URL',
    'aKey', 'aSecret', 'aPassword', 'aCredential', 'aAuth']) {
    assert.throws(() => workerEnv({}, { [name]: 'x' }), /unsafe/);
  }
  const prior = process.env['TEST_WORKER_SECRET'];
  try {
    process.env['TEST_WORKER_SECRET'] = 'sentinel';
    const args = ['-e', "if ('TEST_WORKER_SECRET' in process.env || process.env.TZ !== 'UTC') process.exit(1)"];
    assert.equal((await runCommand({ args }, makeTmp(t, 'worker'), 5000)).code, 0);
  } finally {
    if (prior === undefined) delete process.env['TEST_WORKER_SECRET'];
    else process.env['TEST_WORKER_SECRET'] = prior;
  }
});

test('E4 controller rejects implicit, in-tree and symlinked adapters before import', async t => {
  const repo = makeTmp(t, 'pr'), outside = makeTmp(t, 'controller');
  const file = join(repo, 'adapter.mjs'), marker = join(repo, 'loaded'), alias = join(outside, 'link.mjs');
  put(repo, { 'adapter.mjs': "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('loaded', import.meta.url), 'x')" });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  symlinkSync(file, alias);
  for (const flags of [['--adapter', file], ['--trust-adapter', file], ['--trust-adapter', alias]]) {
    assert.equal(await ciMain(['local', ...flags], { repo, stderr: () => {} }), 2);
    assert.equal(existsSync(marker), false);
  }
});

test('manifest CLI verifies the pinned trunk and reports changed and absent actions as misses', async t => {
  const root = makeTmp(t, 'verify');
  const signer = keygenCiSigner(), trunk = '1'.repeat(40), today = '2026-12-15';
  const ctx = manifestContext(root, trunk, today);
  const input = { kind: 'S', pathOrKey: 'optional', digest: 'missing' } as const;
  const row = { inputs: [input], result: 'pass', ms: 1 } as const;
  const payload = mintManifestV2(ctx, signer.kid, { check: row }, Date.now());
  put(root, { pub: signer.signerJson, batch: signManifestV2(payload, createPrivateKey(signer.privatePem)).toString() });
  const args = ['verify', '--manifest', join(root, 'batch'), '--signer-pub', join(root, 'pub'), '--trunk-sha', trunk, '--today'];
  let text = '';
  const opts = { repo: root, stdout: (s: string) => { text = s; } };
  assert.equal(await ciMain([...args, today, 'check', 'new'], opts), 0);
  assert.deepEqual(parseJson(text), { hits: ['check'], misses: ['new'] });
  put(root, { optional: 'present' });
  assert.equal(await ciMain([...args, today], opts), 0);
  assert.deepEqual(parseJson(text), { hits: [], misses: ['check'] });
  assert.equal(await ciMain([...args, '2026-12-16'], opts), 1);
});

test('worker options retain safe overrides, force UTC, and omit an empty Node flag list', async t => {
  assert.deepEqual(workerEnv({ NODE_OPTIONS: '--import=ignored' }, { TZ: 'ignored', MODE: 'fast' }), { TZ: 'UTC', MODE: 'fast' });
  const args = ['-e', "if (process.env.MODE !== 'fast') process.exit(1)"];
  assert.equal((await runCommand({ args, env: { MODE: 'fast' } }, makeTmp(t, 'worker'), 5000)).code, 0);
});
