import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { ciMain } from './cli.ts';
import { checkoutFiles, readResidency, residencyFindings, type Residency } from './residency.ts';

const local: Residency = { mode: 'local_only', syntheticOnly: false, forbiddenPaths: [] };
const rules = (policy: Residency, env: NodeJS.ProcessEnv, workerEnv: NodeJS.ProcessEnv = {}, runsOn = 'self-hosted', files: string[] = []) =>
  residencyFindings(policy, { env, workerEnv, runsOn, files }).map(({ rule, name }) => `${rule} ${name}`);

test('local_only refuses cloud upload settings, hosted runners and secrets in the environment of a check', () => {
  assert.deepEqual(rules(local, { SISO_R2_BUCKET: 'b', SISO_R2_ENDPOINT: '', PATH: '/bin' }), ['cloud-offload-env SISO_R2_BUCKET']);
  const hosted = { GITHUB_ACTIONS: 'true' };
  assert.deepEqual(rules(local, hosted, {}, 'ubuntu-24.04'), ['hosted-runner ubuntu-24.04']);
  assert.deepEqual(rules(local, { ...hosted, RUNNER_ENVIRONMENT: 'github-hosted' }, {}, 'fast'), ['hosted-runner fast']);
  assert.deepEqual(rules({ ...local, syntheticOnly: true }, hosted, {}, 'ubuntu-24.04'), []);
  assert.deepEqual(rules(local, hosted), []);
  assert.deepEqual(rules(local, {}, { DEPLOY_TOKEN: 'x', NOTE: 'ghp_' + 'a1'.repeat(18), KEYBOARD: 'us' }),
    ['secret-in-worker-env DEPLOY_TOKEN', 'secret-in-worker-env NOTE']);
  assert.deepEqual(rules({ ...local, mode: 'cloud_ok' }, { ...hosted, SISO_R2_BUCKET: 'b' }, { DEPLOY_TOKEN: 'x' }, 'ubuntu-24.04'), []);
});

test('a forbidden path is found in either mode, in any case, through a link name and when Git ignores it', t => {
  const repo = makeTmp(t, 'residency');
  put(repo, { '.gitignore': '*.dump', 'fixtures/Real.DUMP': 'x', 'fixtures/fake.json': '{}', '.out/old.dump': 'x' });
  symlinkSync('/nowhere', join(repo, 'link.dump'));
  const policy: Residency = { mode: 'cloud_ok', syntheticOnly: false, forbiddenPaths: ['**/*.dump', 'exports'] };
  assert.deepEqual(rules(policy, {}, {}, 'x', [...checkoutFiles(repo)]), ['forbidden-path fixtures/Real.DUMP', 'forbidden-path link.dump']);
  put(repo, { 'exports/a.txt': 'x' });
  assert.ok(rules(policy, {}, {}, 'x', [...checkoutFiles(repo)]).includes('forbidden-path exports'));
});

test('the contract refuses a typo in the fence', () => {
  assert.equal(readResidency(undefined), undefined);
  assert.deepEqual(readResidency({ mode: 'local_only' }), local);
  for (const bad of [null, {}, { mode: 'local' }, { mode: 'local_only', syntheticOnly: 'yes' }, { mode: 'local_only', forbiddenPaths: '*.dump' },
    { mode: 'local_only', forbiddenPaths: ['../x'] }, { mode: 'local_only', forbiddenPath: [] }])
    assert.throws(() => readResidency(bad), Error, JSON.stringify(bad));
});

test('siso ci run stops before any check when the fence is broken, and names no value', async t => {
  const repo = makeTmp(t, 'residency-run');
  put(repo, { 'check.ts': 'process.exitCode = 0;', 'bedrock-ci.json': {
    schema: 'siso.bedrock-ci/1', checks: [{ name: 'suite', cmd: [process.execPath, 'check.ts'] }],
    clocks: { edit: ['suite'], pr: ['suite'], trunk: ['suite'] }, runner: { runsOn: 'self-hosted', cacheDir: 'build', pgPoolMode: 'off' },
    gates: { static: true }, cachePolicy: { edit: 'read-only', pr: 'read-only', trunk: 'read-only' }, residency: { mode: 'local_only' },
  } });
  const run = async (env: NodeJS.ProcessEnv) => {
    let log = '';
    const print = (s: string) => { log += s; };
    const code = await ciMain(['run', '--clock', 'pr'], {
      repo, env: { PATH: process.env['PATH'], HOME: repo, ...env }, stdout: print, stderr: print,
    });
    return { code, log: () => log };
  };
  const red = await run({ SISO_R2_BUCKET: 'private-name' });
  assert.equal(red.code, 1, red.log());
  assert.match(red.log(), /FAIL residency[^]*SISO_R2_BUCKET/);
  assert.doesNotMatch(red.log(), /private-name|PASS suite/);
  const green = await run({});
  assert.equal(green.code, 0, green.log());
});
