import assert from 'node:assert/strict';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import { checkWorkflowPhysics } from '../gates/index.ts';
import { loadCiFastConfig } from './ci-fast-config.ts';
import { ciMain } from './cli.ts';

const file = 'bedrock-ci.json';
const plan = {
  schema: 'siso.bedrock-ci/1',
  checks: [{ name: 'quick', cmd: [process.execPath, '--version'] }, { name: 'all', cmd: [process.execPath, 'check.ts'] }],
  clocks: { edit: ['quick'], pr: ['all'], trunk: ['quick', 'all'] },
  runner: { runsOn: 'ubuntu-24.04', cacheDir: 'local', pgPoolMode: 'auto' },
  gates: { static: true },
  cachePolicy: { edit: 'read-only', pr: 'read-only', trunk: 'on-success' },
};

function consumer(t: TestContext) {
  const repo = makeTmp(t, 'ci-fast'), temp = makeTmp(t, 'ci-job');
  const output = join(temp, 'output');
  put(temp, { output: '' });
  put(repo, { [file]: plan, 'check.ts': 'process.exitCode = 0;' });
  const actions = {
    PATH: process.env['PATH'], GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main',
    GITHUB_OUTPUT: output, GITHUB_WORKSPACE: temp, SISO_CI_DEFAULT_BRANCH: 'main', SISO_CI_RUNS_ON: plan.runner.runsOn,
  };
  const run = async (clock: string, env: NodeJS.ProcessEnv = {}, path = file) => {
    let log = '';
    const print = (s: string) => { log += s; };
    const code = await ciMain(['run', '--clock', clock, '--config-path', path], {
      repo, env: { ...actions, ...env }, stdout: print, stderr: print,
    });
    return { code, log };
  };
  return { repo, run, output: () => readFileSync(output, 'utf8') };
}

test('strict consumer profile refuses typos, missing or empty clocks, unsafe inputs and ambiguous checks', t => {
  const { repo } = consumer(t);
  assert.deepEqual(loadCiFastConfig(repo).clocks, plan.clocks);
  for (const bad of [
    { schema: 'siso.bedrock-ci/2' }, { extra: true }, { runner: null }, { runner: { ...plan.runner, cacheDir: '../trunk' } },
    { runner: { ...plan.runner, pgPoolMode: 'maybe' } }, { runner: { ...plan.runner, runsOn: '' } },
    { clocks: { edit: ['quick'], pr: ['all'] } }, { clocks: { ...plan.clocks, pr: [] } },
    { clocks: { ...plan.clocks, pr: ['unknown'] } }, { clocks: { ...plan.clocks, edit: ['quick', 'quick'] } },
    { checks: [] }, { checks: [...plan.checks, ...plan.checks] }, { checks: [{ name: 'quick', cmd: 'echo' }] },
    { checks: plan.checks.map(check => ({ ...check, typo: true })) }, { gates: { static: false } },
    { gates: { static: true, 'speed-audit': { compare: '/outside' } } }, { gates: { static: true, 'wiring-gate': {} } },
    { gates: { static: true, healer: { targets: [] } } }, { gates: { static: true, healer: { targets: ['file.txt'] } } },
    { gates: { static: true, healer: { targets: ['input.ts'], write: true } } },
    { gates: { static: true, sandbox: { entry: '../run.ts' } } }, { gates: { static: true, sandbox: { entry: 'run.ts', required: 0 } } },
    { gates: { static: true, 'curator-gate': { base: 'base', head: '/tmp', item: 'item.json' } } },
    { gates: { static: true, 'cost-ledger': { input: '../costs.json' } } },
    { cachePolicy: { ...plan.cachePolicy, trunk: 'always' } }, { cachePolicy: { ...plan.cachePolicy, edit: 'on-success' } },
    { cachePolicy: { ...plan.cachePolicy, prWrite: true } }, { cachePolicy: undefined }, { testGlobs: [3] },
  ]) {
    put(repo, { [file]: { ...plan, ...bad } });
    assert.throws(() => loadCiFastConfig(repo), Error, JSON.stringify(bad));
  }
  put(repo, { [file]: JSON.stringify(plan).replace('"pr":"read-only"', '"pr":"always","pr":"read-only"') });
  assert.throws(() => loadCiFastConfig(repo), /duplicate/);
  symlinkSync(join(KIT_ROOT, 'package.json'), join(repo, 'escape'));
  assert.throws(() => loadCiFastConfig(repo, 'escape'), /escapes/);
});

test('E1/F05 denies a PR write request before execution and isolates inherited shared paths and capabilities', async t => {
  const { repo, run, output } = consumer(t);
  const shared = makeTmp(t, 'shared');
  const pr = {
    GITHUB_EVENT_NAME: 'pull_request', SISO_CI_SIGNING_KEY_FILE: 'forbidden', SISO_CI_PROOF_WRITE: '1',
    SISO_CI_TRUNK_CAS_DIR: shared, SISO_TSBUILDINFO_DIR: shared, SISO_TSBUILDINFO_WRITE: '1',
    SISO_PG_SNAP_DIR: shared, SISO_PG_SNAP_WRITE: '1',
  };
  put(repo, { [file]: { ...plan, cachePolicy: { ...plan.cachePolicy, pr: 'on-success' } } });
  const denied = await run('pr', pr);
  assert.equal(denied.code, 2);
  assert.match(denied.log, /read-only/);
  put(shared, { sentinel: 'trunk' });
  put(repo, { [file]: plan, 'check.ts': `
    import assert from 'node:assert/strict';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const env = process.env;
    assert.equal(env.SISO_CI_CLOCK, 'pr');
    assert.equal(env.SISO_PG_PROXY_MODE, 'auto');
    for (const key of ['SISO_CI_PROOF_WRITE', 'SISO_TSBUILDINFO_WRITE', 'SISO_PG_SNAP_WRITE']) assert.equal(env[key], '0');
    assert.equal(env.SISO_CI_SIGNING_KEY_FILE, undefined);
    assert.equal(env.GITHUB_OUTPUT, undefined);
    for (const key of ['SISO_CI_TRUNK_CAS_DIR', 'SISO_TSBUILDINFO_DIR', 'SISO_PG_SNAP_DIR']) {
      mkdirSync(env[key], { recursive: true });
      writeFileSync(join(env[key], 'sentinel'), 'modified');
    }` });
  assert.equal((await run('trunk', pr)).code, 2);
  assert.equal((await run('trunk', { GITHUB_REF: 'refs/heads/other' })).code, 2);
  const result = await run('pr', pr);
  assert.equal(result.code, 0, result.log);
  assert.doesNotMatch(result.log, /PASS\s+quick/);
  assert.equal(readFileSync(join(shared, 'sentinel'), 'utf8'), 'trunk');
  assert.equal(output(), '');
});

test('only successful default-branch trunk checks can request a snapshot save', async t => {
  const { run, repo, output } = consumer(t);
  assert.equal((await run('bad')).code, 2);
  assert.equal((await run('pr', { SISO_CI_RUNS_ON: 'different' })).code, 2);
  put(repo, { 'check.ts': 'process.exitCode = 1;' });
  assert.equal((await run('edit')).code, 0);
  assert.equal((await run('trunk')).code, 1);
  put(repo, { 'check.ts': 'process.exitCode = 0;', [file]: { ...plan, cachePolicy: { ...plan.cachePolicy, trunk: 'read-only' } } });
  assert.equal((await run('trunk')).code, 0);
  assert.equal(output(), '');
  put(repo, { [file]: '{', 'ci/custom.json': plan });
  const result = await run('trunk', {}, 'ci/custom.json');
  assert.equal(result.code, 0, result.log);
  assert.match(result.log, /PASS\s+quick/);
  assert.match(result.log, /PASS\s+all/);
  assert.equal(output(), 'publish=true\n');
});

test('speed comparison requires a real baseline matching a measured check before publishing', async t => {
  const { repo, run, output } = consumer(t);
  const baseline = (id: string) => ({ schema: 'siso.speed-audit/1', version: '1', items: [{ id, ms: 100000 }] });
  put(repo, { [file]: { ...plan, gates: { static: true, 'speed-audit': { compare: 'base.json' } } } });
  assert.equal((await run('trunk')).code, 2);
  put(repo, { 'base.json': { schema: 'siso.speed-audit/1', items: [{ id: 'all', ms: 'oops' }] } });
  assert.equal((await run('trunk')).code, 2);
  put(repo, { 'base.json': baseline('absent') });
  assert.equal((await run('trunk')).code, 2);
  assert.equal(output(), '');
  put(repo, { 'base.json': baseline('all') });
  const result = await run('trunk');
  assert.equal(result.code, 0, result.log);
  assert.equal(output(), 'publish=true\n');
});

test('a check name that resembles a CLI option cannot turn a failing run into --help', async t => {
  const { repo, run, output } = consumer(t);
  put(repo, { [file]: {
    ...plan, checks: [{ name: '--help', cmd: [process.execPath, 'fail.ts'] }],
    clocks: { edit: ['--help'], pr: ['--help'], trunk: ['--help'] },
  }, 'fail.ts': 'process.exitCode = 1;' });
  const result = await run('trunk');
  assert.equal(result.code, 1, result.log);
  assert.match(result.log, /FAIL\s+--help/);
  assert.equal(output(), '');
});

test('reusable workflow has one independently guarded cache writer and pinned actions', () => {
  const path = '.github/workflows/ci-fast.yml';
  const workflow = readFileSync(join(KIT_ROOT, path), 'utf8');
  assert.deepEqual(checkWorkflowPhysics(path, workflow), []);
  assert.match(workflow, /workflow_call:/);
  assert.doesNotMatch(workflow, /actions\/cache@|persist-credentials: true/);
  assert.equal(workflow.match(/actions\/cache\/save@/g)?.length, 1);
  assert.equal(workflow.match(/path: \.out\/bedrock-trunk$/gm)?.length, 2);
  const save = /- name: Save manifests[^]*?(?=\n {6}- |$)/.exec(workflow)?.[0] ?? '';
  assert.match(save, /actions\/cache\/save@/);
  for (const guard of ["success()", "inputs.clock == 'trunk'", "github.event_name == 'push'", 'github.event.repository.default_branch',
    "steps.gates.outputs.publish == 'true'"]) assert.notEqual(save.indexOf(guard), -1, guard);
  for (const action of workflow.matchAll(/uses: (\S+)/g)) assert.match(action[1] ?? '', /@[0-9a-f]{40}$/);
});
