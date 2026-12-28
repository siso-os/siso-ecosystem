import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, must, put } from '../../test-support/support.ts';
import { sha256 } from '../contract/contract.api.ts';
import { checkLocks } from '../teeth/index.ts';
import { init, main, kitFiles, kitFindings, NO_PROOFS_YET, readLock, sync } from './kit.ts';
import { checkLaws, LIMITS } from './laws.ts';

// A real-looking team: siso-locks flags the kit's stand-in owner (locks/codeowners-placeholder).
const params = { name: 'client', role: 'client', liveHosts: [], trunks: [], owners: ['@example-org/enforcement-owners'] } as const;
const workflow = '.github/workflows/verify.yml';
const pushOnly = { ...params, verifyTriggers: 'push-only' } as const;
const repoSize = { bytes: 140_000_000, reason: 'Checked-in reference fixtures for the replay suite' };

function lockOf(dir: string) {
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string', typeof lock === 'string' ? lock : '');
  return lock;
}

test('default verify pins the ref-scoped single-pass workflow at a fixed revision', () => {
  const body = must(kitFiles(params, 'a'.repeat(40)).find(s => s.path === workflow)).body;
  // The stamp binds trigger, concurrency and command order together.
  assert.equal(sha256(body), '04277f268659c379734e5302e90dc20dcaebf41c43201cdb9a6ba5460f56be3d');
  assert.match(body, /^on:\n  pull_request:\n  push:\n    branches: \[main\]$/m);
  assert.match(body, /^ {6}- run: npm run typecheck\n {6}- run: npm run verify -- --no-typecheck --no-test\n {6}- run: npm test$/m);
});

test('the daily freshness check is pinned whole, and never runs on a pull request', () => {
  const body = must(kitFiles(params, 'a'.repeat(40)).find(s => s.path === '.github/workflows/kit-freshness.yml')).body;
  assert.equal(sha256(body), '62b4dfa15d9d5f1b61e28bc09fee72e86ecd31641bd1f24276e0b4c930833855');
  assert.match(body, /^on:\n  schedule:\n    - cron: '13 4 \* \* \*'\n  workflow_dispatch:$/m);
  assert.match(body, /siso-autoupdate\.ts check --remote/);
});

for (const config of [params, pushOnly]) {
  const mode = config === pushOnly ? 'push-only' : 'default';
  test(`verify (${mode}) passes consumer locks and still requires the full suite`, t => {
    const dir = makeTmp(t, 'verify-triggers');
    init(dir, config, { git: false });
    const body = readFileSync(join(dir, workflow), 'utf8');
    assert.deepEqual(checkLocks(dir), []);
    if (mode === 'push-only') {
      assert.doesNotMatch(body, /pull_request|SISO_CI_PR_RUNS_ON/);
      assert.match(body, /^on:\n  push:\n    branches: \[main\]\npermissions:/m);
      assert.ok(body.includes("vars.SISO_CI_RUNS_ON || 'ubuntu-24.04'"));
    } else assert.match(body, /^  pull_request:$/m);
    assert.match(body, /- if: runner\.environment == 'github-hosted' && github\.event\.repository\.private\n +run: echo "::warning::this private repo spends/);
    assert.deepEqual(lockOf(dir).params, { ...config, proofsOff: NO_PROOFS_YET });
    put(dir, { [workflow]: body.replace('      - run: npm test\n', '') });
    assert.ok(checkLocks(dir).some(f => f.rule === 'workflow/missing-test'));
    put(dir, { [workflow]: body.replace('      - run: npm run typecheck\n', '') });
    assert.ok(checkLocks(dir).some(f => f.rule === 'workflow/missing-typecheck'));
  });
}

test('sync follows kit.lock trigger changes in both directions and keeps the size reason', t => {
  const dir = makeTmp(t, 'sync-verify');
  init(dir, params, { git: false });
  const original = readFileSync(join(dir, workflow), 'utf8');
  for (const next of [{ ...pushOnly, repoSize }, params]) {
    put(dir, { 'kit.lock': { ...lockOf(dir), params: next } });
    assert.ok(kitFindings(dir, lockOf(dir)).some(f => f.rule === 'kit/drift' && f.file === workflow));
    assert.deepEqual(sync(dir).updated, [workflow]);
    const lock = lockOf(dir);
    assert.deepEqual(lock.params, { ...next, proofsOff: NO_PROOFS_YET });
    assert.deepEqual(kitFindings(dir, lock), []);
    assert.deepEqual(checkLocks(dir), []);
    assert.deepEqual(sync(dir).updated, []);
  }
  assert.equal(readFileSync(join(dir, workflow), 'utf8'), original);
});

test('140 MB breaks the default cap, fits an explained cap exactly, and one more byte fails', t => {
  const dir = makeTmp(t, 'repo-size');
  init(dir, params, { git: false });
  const sizes = new Map(Array.from({ length: 140 }, (_, i): [string, number] => [`data/${i}.txt`, 1_000_000]));
  sizes.set(workflow, 0);
  const findings = () => checkLaws(dir, [...sizes.keys()], sizes);
  assert.deepEqual(findings(), [{ law: 'repo-size', message: `the tree is 140000000 bytes, over the ${LIMITS.repoBytes}-byte repo cap` }]);
  put(dir, { 'kit.lock': { ...lockOf(dir), params: { ...params, repoSize } } });
  assert.deepEqual(findings(), []);
  sizes.set(workflow, 1);
  assert.deepEqual(findings(), [{ law: 'repo-size', message: 'the tree is 140000001 bytes, over the 140000000-byte repo cap' }]);
  sizes.set('data/0.txt', LIMITS.blobBytes + 1);
  assert.deepEqual(findings().map(f => f.law), ['blob-size', 'repo-size']);
});

test('a bad trigger or unexplained, fractional or unsafe byte limit cannot enter a stamp', t => {
  const dir = makeTmp(t, 'bad-params');
  init(dir, params, { git: false });
  const lock = lockOf(dir);
  const badReasons = ['', ' \t ', 1].map(reason => ({ bytes: repoSize.bytes, reason }));
  const badLimits = [0, -1, 1.5, 2 ** 53, '12000000'].map(bytes => ({ bytes, reason: repoSize.reason }));
  for (const bad of [null, repoSize.bytes, { bytes: repoSize.bytes }, ...badReasons, ...badLimits]) {
    put(dir, { 'kit.lock': { ...lock, params: { ...params, repoSize: bad } } });
    const error = readLock(dir);
    assert.ok(typeof error === 'string');
    assert.match(error, /repoSize/);
    assert.throws(() => sync(dir), /repoSize/);
    assert.ok(checkLaws(dir, ['data'], new Map([['data', repoSize.bytes]])).some(f => f.law === 'repo-size'));
  }
  put(dir, { 'kit.lock': { ...lock, params: { ...params, verifyTriggers: 'off' } } });
  assert.throws(() => sync(dir), /verifyTriggers/);
  const fresh = makeTmp(t, 'blank-reason');
  assert.throws(() => init(fresh, { ...params, repoSize: { ...repoSize, reason: ' ' } }), /repoSize/);
  assert.equal(existsSync(join(fresh, 'kit.lock')), false);
});

test('strictWorkflows flags unowned workflows and local actions while permitting allowedWorkflows', t => {
  const dir = makeTmp(t, 'strict-workflows');
  const strictParams = { ...params, strictWorkflows: true, allowedWorkflows: ['v3-pr-fast.yml'] } as const;
  init(dir, strictParams, { git: true });
  put(dir, {
    '.github/workflows/v3-pr-fast.yml': 'name: fast\n',
    '.github/workflows/quick.yml': 'name: sneaky\n',
    '.github/workflows/extra.yaml': 'name: sneaky-yaml\n',
    '.github/actions/local/action.yml': 'name: sneaky-action\n',
  });
  const unowned = kitFindings(dir, lockOf(dir)).filter(f => f.rule === 'kit/workflow-unowned');
  assert.deepEqual(
    unowned.map(f => f.file).toSorted(),
    ['.github/actions/local/action.yml', '.github/workflows/extra.yaml', '.github/workflows/quick.yml'],
  );
  // Default (strictWorkflows omitted) does not break existing repos with extra workflows.
  const loose = makeTmp(t, 'loose-workflows');
  init(loose, params, { git: true });
  put(loose, { '.github/workflows/custom.yml': 'name: custom\n' });
  assert.deepEqual(kitFindings(loose, lockOf(loose)).filter(f => f.rule === 'kit/workflow-unowned'), []);
});

test('local-daemon stamps a locked dispatch fallback and preserves strict workflow checks', t => {
  const dir = makeTmp(t, 'local-ci');
  init(dir, { ...params, ciMode: 'local-daemon' }, { git: false });
  const body = readFileSync(join(dir, workflow), 'utf8');
  assert.match(body, /^on:\n  workflow_dispatch:\npermissions:/m);
  assert.equal(lockOf(dir).params.ciMode, 'local-daemon');
  assert.deepEqual(checkLocks(dir), []);
  for (const [step, rule] of [['npm test', 'missing-test'], ['--verify-live', 'prove-live']] as const) {
    put(dir, { [workflow]: body.replace(step, '') });
    assert.ok(checkLocks(dir).some(f => f.rule === 'workflow/' + rule));
  }
  put(dir, { [workflow]: body, 'package.json': { scripts: { test: 'node --test' } }, '.siso/ci-daemon.json': {} });
  const broken = new Set(checkLocks(dir).map(f => f.rule));
  assert.ok(broken.has('workflow/fail-on-skip'));
  assert.ok(broken.has('ci-physics/local-daemon-parity'));
});

test('daemon CLI rejects unknown modes and conflicting triggers before writing', async t => {
  const dir = makeTmp(t, 'daemon-mode');
  const args = ['init', dir, '--name', 'sample', '--no-git', '--ci-mode'];
  assert.equal(await main([...args, 'unknown']), 2);
  assert.equal(existsSync(join(dir, 'kit.lock')), false);
  assert.throws(() => init(dir, { ...pushOnly, ciMode: 'local-daemon' }), /ciMode/);
  assert.equal(await main([...args, 'local-daemon']), 0);
  assert.equal(existsSync(join(dir, '.git')), false);
  const lock = lockOf(dir);
  assert.equal(lock.params.ciMode, 'local-daemon');
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^!\.siso\/ci-daemon\.json$/m);
  put(dir, { 'kit.lock': { ...lock, params: { ...lock.params, verifyTriggers: 'push-only' } } });
  assert.throws(() => sync(dir), /ciMode/);
});

test('init makes the folder a git repo unless told not to', async t => {
  const dir = makeTmp(t, 'init-git');
  assert.equal(await main(['init', dir, '--name', 'sample']), 0);
  assert.equal(existsSync(join(dir, '.git')), true);
});

test('any-device ciMode stamps manual dispatch without centralized daemon policy and passes locks', async t => {
  const dir = makeTmp(t, 'any-device-ci');
  assert.equal(await main(['init', dir, '--name', 'sample', '--no-git', '--owners', '@example-org/enforcement-owners', '--ci-mode', 'any-device']), 0);
  const lock = lockOf(dir);
  assert.equal(lock.params.ciMode, 'any-device');
  assert.match(readFileSync(join(dir, workflow), 'utf8'), /^on:\n  workflow_dispatch:\npermissions:/m);
  assert.equal(existsSync(join(dir, '.siso', 'ci-daemon.json')), false);
  assert.doesNotMatch(readFileSync(join(dir, '.gitignore'), 'utf8'), /^!\.siso\/ci-daemon\.json$/m);
  assert.deepEqual(checkLocks(dir), []);
  assert.throws(() => init(makeTmp(t, 'any-device-conflict'), { ...pushOnly, ciMode: 'any-device' }), /ciMode/);
});

test('stamped .gitignore ignores .siso except the sync baseline in default mode', t => {
  const dir = makeTmp(t, 'gitignore-manifest');
  init(dir, params, { git: false });
  const gi = readFileSync(join(dir, '.gitignore'), 'utf8');
  assert.match(gi, /^node_modules\/$/m);
  assert.match(gi, /^!\.siso\/sync-baseline\.json$/m);
  assert.match(gi, /^!\.siso\/sync-baseline\.json$/m);
  assert.match(gi, /^\.bedrock\/$/m);
  // a helper's checkout is a whole second copy of the repo: read as new files, every turn check fails on it
  assert.match(gi, /^\.claude\/worktrees\/$/m);
  assert.doesNotMatch(gi, /^!\.siso\/ci-daemon\.json$/m);
});

test('the stamped daily job compares the pin with the newest release tag and never runs on a pull request', () => {
  const body = must(kitFiles(params, 'a'.repeat(40)).find((s) => s.path === '.github/workflows/kit-freshness.yml')).body;
  assert.match(body, /siso-autoupdate\.ts check --remote "https:\/\/github\.com\/\$REPO\.git"/);
  assert.match(body, new RegExp(`ref: ${'a'.repeat(40)}`), 'the judging code is the pinned kit');
  assert.match(body, /^  schedule:\n    - cron: '/m);
  assert.doesNotMatch(body, /pull_request/);
});

test('every hook file the stamped .claude/settings.json runs is stamped too', () => {
  const stamps = kitFiles(params, 'a'.repeat(40));
  const run = [...must(stamps.find((s) => s.path === '.claude/settings.json')).body.matchAll(/\$CLAUDE_PROJECT_DIR\/([^"\\ ]+)/g)].map((m) => m[1]);
  // bash-guard, live-and-secret-guard, generated-file-guard, stop-verify: 2.20.0 unwired tamper-guard from the file tools.
  assert.ok(run.length >= 4, `hook files run: ${run.join(', ')}`);
  assert.deepEqual(run.filter((f) => !stamps.some((s) => s.path === f)), []);
});
