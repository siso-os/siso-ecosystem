// The planted bugs are the ones the t3code test was written for: a write token on a job that installs, and a deploy secret
// moved from its step's env to the job's env.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkflowCredentials } from './workflow-credentials.ts';

const rules = (yml: string): string[] => checkWorkflowCredentials('wf.yml', yml).map((f) => f.rule);

const CLEAN = `name: preview
on: [pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - run: pnpm install --frozen-lockfile
      - run: pnpm test
  deploy:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      deployments: read
    steps:
      - uses: actions/checkout@v4
      - run: pnpm install --ignore-scripts
      - name: Deploy preview
        run: npx vercel deploy --token "$VERCEL_TOKEN"
        env:
          VERCEL_TOKEN: \${{ secrets.VERCEL_TOKEN }}
  publish:
    runs-on: ubuntu-24.04
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v4
      - run: git tag "v$VERSION" && git push origin "v$VERSION"
`;

test('a read-only build and a deploy secret held by its one step pass', () => {
  assert.deepEqual(rules(CLEAN), []);
});

test('planted: contents: write on a job that runs pnpm install is red', () => {
  const bad = CLEAN.replace('  test:\n    runs-on: ubuntu-24.04\n', '  test:\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: write\n');
  assert.notEqual(bad, CLEAN);
  assert.deepEqual(rules(bad), ['ci/write-token-runs-code']);
});

test('planted: the deploy secret moved from the step env to the job env is red', () => {
  const bad = CLEAN.replace('        env:\n          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n', '')
    .replace('      deployments: read\n', '      deployments: read\n    env:\n      VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n');
  assert.deepEqual(rules(bad), ['ci/secret-in-job-env']);
});

test('a secret in the workflow env, an app token beside a build, and a secret on an installing step are red', () => {
  const top = CLEAN.replace('jobs:\n', 'env:\n  NPM_TOKEN: ${{ secrets.NPM_TOKEN }}\njobs:\n');
  assert.deepEqual(rules(top), ['ci/secret-in-workflow-env']);
  const app = CLEAN.replace('      - run: pnpm test\n', '      - run: pnpm test\n      - uses: actions/create-github-app-token@v1\n');
  assert.deepEqual(rules(app), ['ci/write-token-runs-code']);
  const install = CLEAN.replace('pnpm install --ignore-scripts', 'pnpm install');
  assert.deepEqual(rules(install), []);
  const before = '      - run: pnpm install --ignore-scripts\n      - name: Deploy preview\n        run: npx vercel';
  const held = CLEAN.replace(before, '      - name: Deploy preview\n        run: pnpm install && npx vercel');
  assert.deepEqual(rules(held), ['ci/secret-with-install']);
});

test('a job with no permissions anywhere takes the repository default and is red; a workflow-level write is inherited', () => {
  assert.deepEqual(rules(CLEAN.replace('permissions:\n  contents: read\njobs:', 'jobs:')), ['ci/undeclared-permissions']);
  assert.deepEqual(rules(CLEAN.replace('permissions:\n  contents: read\njobs:', 'permissions: write-all\njobs:')), ['ci/write-token-runs-code']);
});

test('planted: a workflow or job the parser cannot read is red, not clean', () => {
  assert.deepEqual(rules('name: x\non: [push]\njobs: { build: { runs-on: ubuntu-24.04, steps: [{ run: npm ci }] } }\n'), ['ci/unread-workflow']);
  assert.deepEqual(rules('name: x\non: [push]\n'), ['ci/unread-workflow']);
  const flowSteps = 'permissions: {}\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps: [{ run: npm ci }]\n';
  assert.deepEqual(rules(flowSteps), ['ci/unread-job']);
  const reusable = 'permissions: {}\njobs:\n  call:\n    uses: ./.github/workflows/other.yml\n';
  assert.deepEqual(rules(reusable), [], 'a call to a reusable workflow has no steps of its own');
});

test('planted: the CLI with no workflow to read exits 2, never 0', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wf-cred-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./workflow-credentials.ts', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, dir], { encoding: 'utf8' });
  assert.equal(run().status, 2, 'no .github/workflows');
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, '.github', 'workflows', 'README.md'), 'not a workflow');
  assert.match(run().stderr, /vacuous green is red/);
  writeFileSync(join(dir, '.github', 'workflows', 'ok.yml'), CLEAN);
  assert.equal(run().status, 0);
});

test("Bedrock's own workflows hold only the one write token we know of, on main after certification", () => {
  const dir = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
  const read = readdirSync(dir).filter((f) => f.endsWith('.yml'));
  assert.ok(read.length >= 2, 'the workflows were found and read');
  const found = read.toSorted()
    .flatMap((f) => checkWorkflowCredentials(f, readFileSync(`${dir}${f}`, 'utf8')).map((x) => `${f} ${x.rule} ${x.message.split(' ')[1] ?? ''}`));
  // `tag` pushes the release tag and runs bin/ and truth/ provers from main after the merge queue certified that commit.
  // Splitting it so the provers run read-only is a follow-up for verify.yml's owner; any new finding is red here.
  assert.deepEqual(found, ['verify.yml ci/write-token-runs-code tag']);
});
