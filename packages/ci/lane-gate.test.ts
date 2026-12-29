import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { field, parseJson } from '../contract/contract.api.ts';
import { ciMain } from './cli.ts';
import { readJobBlock, readLanes } from './lane-gate.ts';

const FILE = '.github/workflows/ci.yml';
const workflow = ({ lint = 'v1', build = 'make', env = '1' } = {}) => `on: pull_request
env:
  LEVEL: ${env}
jobs:
  lint:
    steps:
      - uses: owner/lint@${lint}
  # The slow one.
  mac:
    runs-on: macos-15
    steps:
      - uses: ./.github/actions/setup
      - run: |
          # not a job:
          ${build}
`;

function repository(t: TestContext) {
  const repo = makeTmp(t, 'lane');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim();
  const commit = (files: Record<string, string>) => {
    put(repo, files);
    git('add', '-A');
    git('commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const base = commit({ [FILE]: workflow(), 'mac/app.swift': '1', 'docs/a.md': '1', '.github/actions/setup/action.yml': 'a', '.gitignore': 'out\n' });
  const ask = async (args: readonly string[] = ['--base', base, '--workflow', FILE, '--job', 'mac', '--paths', 'mac/**,*.lock']) => {
    let text = '';
    const print = (s: string) => { text += s; };
    const code = await ciMain(['lane-gate', ...args], { repo, env: { GITHUB_OUTPUT: join(repo, 'out') }, stdout: print, stderr: print });
    return code === 0 ? [field(parseJson(text), 'skip'), field(parseJson(text), 'reason')] : code;
  };
  const from = () => { git('reset', '-q', '--hard', base); };
  return { repo, git, commit, ask, from, base };
}

test('a pin bump in another job skips the lane; its own block, its paths, its action or an inherited setting run it', async t => {
  const { commit, ask, from } = repository(t);
  commit({ [FILE]: workflow({ lint: 'v2' }), 'docs/a.md': '2' });
  assert.deepEqual(await ask(), [true, 'untouched']);
  for (const [files, reason] of [
    [{ [FILE]: workflow({ build: 'make all' }) }, 'job-changed'], [{ [FILE]: workflow({ env: '2' }) }, 'workflow-settings-changed'],
    [{ 'mac/app.swift': '2' }, 'path-changed'], [{ 'deps.lock': '1' }, 'path-changed'], [{ '.github/actions/setup/action.yml': 'b' }, 'path-changed'],
  ] as const) {
    from();
    commit(files);
    assert.deepEqual(await ask(), [false, reason], JSON.stringify(files));
  }
});

test('every doubt runs the lane: no base, a deletion, a lost job, odd YAML, a dirty checkout and an edit of the rules', async t => {
  const { repo, git, commit, ask, from, base } = repository(t);
  const args = (ref: string, job = 'mac') => ['--base', ref, '--workflow', FILE, '--job', job, '--paths', 'mac/**'];
  assert.deepEqual(await ask(args('0'.repeat(40))), [false, 'missing-base']);
  assert.deepEqual(await ask(args('')), [false, 'missing-base']);
  assert.deepEqual(await ask(args(base, 'gone')), [false, 'missing-job']);
  put(repo, { 'docs/a.md': 'edited' });
  assert.deepEqual(await ask(), [false, 'dirty-checkout']);
  from();
  git('rm', '-q', 'docs/a.md');
  git('commit', '-qm', 'gone');
  assert.deepEqual(await ask(), [false, 'deletion']);
  from();
  git('rm', '-q', FILE);
  git('commit', '-qm', 'gone');
  assert.deepEqual(await ask(), [false, 'missing-job']);
  from();
  commit({ [FILE]: workflow().replace('LEVEL: 1', 'LEVEL: &level 1') });
  assert.deepEqual(await ask(), [false, 'unreadable-workflow']);
  from();
  commit({ 'bedrock-ci.json': '{"proofLockout":["rules"]}' });
  assert.deepEqual(await ask(), [false, 'self-edit']);
  const locked = git('rev-parse', 'HEAD');
  commit({ 'rules/one.txt': '1' });
  assert.deepEqual(await ask(args(locked)), [false, 'self-edit']);
});

test('a lane of the contract answers the same question and writes the job output', async t => {
  const { repo, commit, ask } = repository(t);
  const base = commit({ 'bedrock-ci.json': JSON.stringify({ lanes: [{ id: 'mac', workflow: FILE, job: 'mac', paths: ['{mac,ios}/**'] }] }) });
  commit({ 'docs/a.md': '3' });
  assert.deepEqual(await ask(['--base', base, '--lane', 'mac', '--github-output']), [true, 'untouched']);
  assert.equal(readFileSync(join(repo, 'out'), 'utf8'), 'skip=true\n');
  for (const wrong of [['--lane', 'mac'], ['--base', base], ['--base', base, '--lane', 'other'],
    ['--base', base, '--workflow', '../x', '--job', 'a', '--paths', 'b']]) {
    assert.equal(await ask(wrong), 2, wrong.join(' '));
  }
});

test('the block reader keeps comments inside a script, drops the ones between jobs and refuses what it cannot split', () => {
  const read = readJobBlock(workflow(), 'lint');
  assert.ok(read !== null && read !== 'missing');
  assert.doesNotMatch(read.job, /slow one|macos/);
  const mac = readJobBlock(workflow(), 'mac');
  assert.ok(mac !== null && mac !== 'missing');
  assert.match(mac.job, /# not a job:\n {10}make$/);
  assert.deepEqual(mac.uses, ['.github/actions/setup']);
  for (const text of ['jobs: { a: {} }', 'jobs:\n\ta:\n', 'jobs:\n  a: &x\n    b: 1', 'jobs:\n  a:\n    b: 1\n  a:\n    b: 2', '---\njobs:\n  a:\n    b: 1']) {
    assert.equal(readJobBlock(text, 'a'), null, text);
  }
  assert.equal(readJobBlock('name: x', 'a'), 'missing');
  for (const bad of [[], [{ id: 'a' }], [{ id: 'a', job: 'b', paths: ['/etc'] }], [{ id: 'a', job: 'b', paths: ['x'], extra: 1 }]])
    assert.throws(() => readLanes(bad));
});
