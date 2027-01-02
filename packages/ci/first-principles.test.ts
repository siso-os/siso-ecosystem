import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { ciMain } from './cli.ts';
import {
  formatReason,
  hydratedTools,
  migrationDirs,
  readWorkflow,
  reason,
  REASON_IDS,
  REASON_RULES,
  reasonMain,
  type ReasonOptions,
} from './first-principles.ts';
import { CONTRACT_FILE, INIT_PROFILES, planInit } from './init.ts';

type Files = Readonly<Record<string, string>>;
const scan = (t: TestContext, files: Files, options: ReasonOptions = {}) => {
  const repo = makeTmp(t, 'reason');
  put(repo, files);
  return reason(repo, options);
};
const ids = (t: TestContext, files: Files, options?: ReasonOptions) => scan(t, files, options).findings.map(f => f.id);
const pkg = (scripts: Readonly<Record<string, string>>, more: Readonly<Record<string, unknown>> = {}) => JSON.stringify({ scripts, ...more }, null, 2);
/** One workflow with one job for each entry; a job is its lines below the name. */
const flow = (on: string, jobs: Readonly<Record<string, readonly string[]>>): Files => ({
  '.github/workflows/ci.yml': `on: ${on}\njobs:\n${Object.entries(jobs)
    .map(([name, lines]) => `  ${name}:\n${lines.map(line => `    ${line}\n`).join('')}`)
    .join('')}`,
});
const steps = (...lines: readonly string[]): string[] => ['runs-on: ubuntu-24.04', 'steps:', ...lines.map(line => `  - ${line}`)];
const cached = 'uses: actions/cache@v4';
const many = (n: number, text: string, name = (i: number) => `test/t${String(i)}.test.ts`): Files =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [name(i), text]));
const REAL = "import assert from 'node:assert';\nassert.equal(add(1, 2), 3);\n";
const BROWSER = "import { chromium } from 'playwright';\n";
const contract = (gates: Readonly<Record<string, unknown>>, pgPoolMode = 'off') =>
  JSON.stringify({ schema: 'siso.bedrock-ci/1', runner: { runsOn: 'x', cacheDir: 'build', pgPoolMode }, gates: { static: true, ...gates } });
const hook = (command: string) =>
  JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }], Stop: [{ hooks: [{ command: 'node stop.js' }] }] } });
const crate = (name: string): Files => ({ 'Cargo.toml': `[package]\nname = "${name}"\n`, 'src/main.rs': 'fn main() {}' });

/** For each question a repository where it must be asked, and nearly the same one where it must not. */
const CASES: Readonly<Record<string, { readonly slow: Files; readonly fine: readonly Files[]; readonly options?: ReasonOptions }>> = {
  'FP-01': {
    slow: { 'package.json': pkg({ e2e: 'playwright test' }), ...flow('[pull_request]', { e2e: steps(cached, 'run: npm run e2e') }) },
    fine: [
      {
        'package.json': pkg({ e2e: 'playwright test' }),
        ...flow('[pull_request, merge_group]', { e2e: ["if: github.event_name != 'pull_request'", ...steps(cached, 'run: npm run e2e')] }),
      },
      flow('[pull_request]', { e2e: steps(cached, 'run: npx playwright test --grep @smoke') }),
      flow('[schedule]', { e2e: steps(cached, 'run: npx playwright test') }),
    ],
  },
  'FP-02': {
    slow: flow('[pull_request, merge_group]', { test: steps(cached, 'run: npx vitest run') }),
    fine: [
      flow('[pull_request, merge_group]', { test: steps(cached, 'run: node_modules/.bin/siso-test --repo .') }),
      flow('[pull_request]', { test: steps(cached, 'run: npx vitest run') }),
    ],
  },
  'FP-03': {
    slow: { 'package.json': pkg({ build: 'npm run lint && vite build', lint: 'eslint .' }) },
    fine: [{ 'package.json': pkg({ build: 'vite build', lint: 'eslint .' }) }, { 'package.json': pkg({ build: 'tsc -p . --incremental' }) }],
  },
  'FP-04': {
    slow: flow('[pull_request]', { build: steps('uses: actions/checkout@v4', '  with:', '    fetch-depth: 0', 'run: npm ci') }),
    fine: [
      flow('[pull_request]', {
        build: steps(
          'uses: actions/checkout@v4',
          '  with:',
          '    fetch-depth: 0 # reads every commit',
          'uses: actions/setup-node@v4',
          '  with:',
          '    cache: npm',
          'run: npm ci',
        ),
      }),
    ],
  },
  'FP-05': {
    slow: { 'route-manifest.json': '{\n  "generatedBy": "build",\n  "routes": []\n}' },
    fine: [
      { 'route-manifest.json': '{ "generatedBy": "build" }', '.gitattributes': 'route-manifest.json merge=ours\n' },
      { 'manifest.json': '{ "name": "app" }' },
      { 'route-manifest.json': '{ "generatedBy": "build" }', '.gitignore': 'route-manifest.json\n' },
    ],
  },
  'FP-06': {
    slow: { 'a.test.ts': "test('works', () => { expect(true).toBe(true); });" },
    fine: [
      { 'a.test.ts': `// expect(true).toBe(true)\nconst text = 'expect(true).toBe(true)';\n${REAL}` },
      { 'a.test.ts': "vi.mock('./clock');\nexpect(now()).toBe(3);" },
    ],
  },
  'FP-07': {
    slow: { 'package.json': pkg({ typecheck: 'tsc --noEmit' }, { devDependencies: { typescript: '^5.9.0' } }), 'tsconfig.json': '{}' },
    fine: [
      { 'package.json': pkg({ typecheck: 'tsc --noEmit --incremental' }) },
      { 'package.json': pkg({ typecheck: 'tsc --noEmit' }, { devDependencies: { typescript: '^7.0.0' } }) },
      { 'package.json': pkg({ typecheck: 'tsc --noEmit' }), 'tsconfig.json': '{ "compilerOptions": { "incremental": true } }' },
    ],
  },
  'FP-08': {
    slow: { ...many(20, REAL), ...flow('[pull_request]', { test: steps(cached, 'run: npx vitest run') }) },
    fine: [
      { ...many(20, REAL), ...flow('[pull_request]', { test: steps(cached, 'run: npx vitest run --changed origin/main') }) },
      { ...many(19, REAL), ...flow('[pull_request]', { test: steps(cached, 'run: npx vitest run') }) },
    ],
  },
  'FP-09': {
    slow: flow('[pull_request]', { web: steps('run: make web'), ios: steps('run: make ios'), api: steps('run: make api') }),
    fine: [
      flow('[pull_request]', { web: steps('run: make web'), ios: ['if: needs.plan.outputs.ios', ...steps('run: make ios')], api: steps('run: make api') }),
      flow('[pull_request]', { plan: steps('run: npx siso-ci lane-gate --base x'), ios: steps('run: make ios'), api: steps('run: make api') }),
    ],
  },
  'FP-10': {
    slow: {
      'src/index.ts': ['a', 'b', 'c', 'd'].map(name => `export * from './${name}.ts';`).join('\n'),
      'src/a.ts': "import { spawn } from 'node:child_process';",
      'src/b.ts': '',
      'src/c.ts': '',
      'src/d.ts': '',
    },
    fine: [
      {
        'src/index.ts': ['a', 'b', 'c', 'd'].map(name => `export * from './${name}.ts';`).join('\n'),
        'src/a.ts': '',
        'src/b.ts': '',
        'src/c.ts': '',
        'src/d.ts': '',
      },
      { 'src/index.ts': "export { run } from './a.ts';", 'src/a.ts': "import { spawn } from 'node:child_process';" },
    ],
  },
  'FP-11': {
    slow: { 'pages.spec.ts': `${BROWSER}${['a', 'b', 'c', 'd', 'e'].map(page => `await page.goto('/${page}');`).join('\n')}` },
    fine: [
      { 'pages.spec.ts': `${BROWSER}await page.goto('/a');` },
      { 'pages.spec.ts': `${BROWSER}const closureHash = 1;\n${"await page.goto('/a');\n".repeat(5)}` },
    ],
  },
  'FP-12': {
    slow: flow('[push]', { rust: steps('run: cargo test --locked') }),
    fine: [
      flow('[push]', { rust: steps('uses: Swatinem/rust-cache@v2', 'run: cargo test --locked') }),
      { 'Cargo.toml': '[workspace]\n', 'a/Cargo.toml': '', 'b/Cargo.toml': '' },
    ],
  },
  'FP-13': {
    slow: { 'a.spec.ts': `${BROWSER}await page.waitForTimeout(500);` },
    fine: [
      { 'a.spec.ts': `${BROWSER}// page.waitForTimeout(500)\nawait page.getByRole('button').click();` },
      { 'a.test.ts': `${REAL}await page.waitForTimeout(500);` },
    ],
  },
  'FP-14': {
    slow: many(2, `${BROWSER}const browser = await chromium.launch();`),
    fine: [many(1, `${BROWSER}const browser = await chromium.launch();`), many(3, `${BROWSER}const context = await shared.newContext();`)],
  },
  'FP-15': {
    slow: many(2, "import { PGlite } from '@electric-sql/pglite';\nconst db = new PGlite();"),
    fine: [many(3, 'const db = new PGlite({ loadDataDir: template });'), many(3, "const text = 'new PGlite()';")],
  },
  'FP-16': {
    slow: { 'test.sh': '#!/bin/sh\nfor f in tests/*.py; do\n  python3 "$f"\ndone\n' },
    fine: [{ 'test.sh': '#!/bin/sh\npython3 -m pytest -q\n' }, many(2, "spawnSync('python3', ['x.py']);")],
  },
  'FP-17': {
    slow: { 'package.json': pkg({ test: 'node --test' }), ...many(20, REAL) },
    fine: [
      { 'package.json': pkg({ test: 'siso-test --repo .' }), ...many(20, REAL) },
      { 'package.json': pkg({ test: 'node --test --test-isolation=none' }), ...many(20, REAL) },
      many(4, 'spawnSync(process.execPath, [cli]);'),
    ],
  },
  'FP-18': {
    slow: { ...many(150, REAL), ...flow('[pull_request]', { test: steps(cached, 'run: npx vitest run') }) },
    fine: [
      {
        ...many(150, REAL),
        ...flow('[pull_request]', {
          test: ['strategy:', '  matrix:', '    shard: [1, 2, 3, 4]', ...steps(cached, 'run: npx vitest run --shard ${{ matrix.shard }}/4')],
        }),
      },
      { ...many(150, REAL), ...flow('[pull_request]', { one: steps(cached, 'run: node --test test/t1.test.ts'), rust: steps(cached, 'run: cargo test') }) },
    ],
  },
  'FP-19': {
    slow: { [CONTRACT_FILE]: contract({}), 'db/migrations/1.sql': 'select 1;' },
    fine: [
      { [CONTRACT_FILE]: contract({ 'fast-gates': true, 'sql-safety': { migrations: 'db/migrations' } }), 'db/migrations/1.sql': 'select 1;' },
      { 'db/migrations/1.sql': 'select 1;' },
    ],
    options: { hydrated: ['siso-fast-gates', 'siso-sqlcheck'] },
  },
  'FP-20': {
    slow: { '.claude/settings.json': hook('sh "$CLAUDE_PROJECT_DIR/.agents/hooks/guard.sh"'), '.agents/hooks/guard.sh': '#!/bin/sh\nnode guard.js\n' },
    fine: [
      { '.claude/settings.json': hook('.out/bin/siso-git-guard') },
      { '.claude/settings.json': hook('sh .agents/hooks/guard.sh'), '.agents/hooks/guard.sh': '#!/bin/sh\n# node guard.js\ngrep -q x\n' },
    ],
  },
  'FP-21': {
    slow: { 'wait.sh': 'while true; do\n  gh pr checks 1\n  gh api repos/x/y\n  sleep 10\ndone\n' },
    fine: [{ 'wait.sh': 'while true; do\n  gh api -H "If-None-Match: $tag" repos/x/y\n  sleep 10\ndone\n' }, { 'once.sh': 'gh api repos/x/y\n' }],
  },
  'FP-22': {
    slow: { 'tools/mutate.ts': 'cpSync(repo, dir, { recursive: true });' },
    fine: [
      { 'tools/mutate.ts': "import { Worker } from 'node:worker_threads';\ncpSync(repo, dir, { recursive: true });" },
      { 'tools/copy.ts': 'cpSync(repo, dir, { recursive: true });' },
    ],
  },
  'FP-23': {
    slow: { 'package.json': '{}', ...crate('fast-lint'), 'run.ts': "spawn('fast-lint');" },
    fine: [
      {
        'package.json': '{}',
        ...crate('fast-lint'),
        'run.ts': "spawn('fast-lint');",
        'lint.test.ts': "// parity with the slow linter\nassert.equal(run('fast-lint'), run('eslint'));",
      },
      crate('tool'),
    ],
  },
  'FP-24': {
    slow: flow('[push]', { test: steps(cached, 'run: npx vitest run') }),
    fine: [
      { ...flow('[push]', { test: steps(cached, 'run: npx vitest run') }), '.github/ci-bench.baseline.json': '{}' },
      flow('[push]', { docs: steps('run: make docs') }),
    ],
  },
};

test('there are 24 questions, each with a planted case', () => {
  assert.deepEqual(
    REASON_IDS,
    Array.from({ length: 24 }, (_, i) => `FP-${String(i + 1).padStart(2, '0')}`),
  );
  assert.deepEqual(Object.keys(CASES), REASON_IDS);
});

test('the README asks the same 24 questions', () => {
  const readme = readFileSync(join(import.meta.dirname, 'README.md'), 'utf8');
  for (const { id, key, question } of REASON_RULES) assert.ok(readme.includes(`| \`${id}\` \`${key}\` | ${question} |`), id);
});

for (const [id, { slow, fine, options }] of Object.entries(CASES)) {
  test(`${id} is asked where it is slow and not where it is fixed`, t => {
    const found = scan(t, slow, options).findings.find(f => f.id === id);
    assert.ok(found, `${id} not found`);
    for (const at of found.evidence)
      assert.ok(Object.hasOwn(slow, at.file) && at.line >= 1 && at.line <= (slow[at.file] ?? '').split('\n').length, JSON.stringify(at));
    for (const text of [found.question, found.primitive, found.fix, found.command, found.guard]) assert.ok(text.length > 5);
    for (const [i, files] of fine.entries()) assert.ok(!ids(t, files, options).includes(id), `${id} fine[${String(i)}]`);
  });
}

const CLEAN: Files = {
  'package.json': pkg(
    { build: 'vite build', typecheck: 'tsc --noEmit --incremental', lint: 'oxlint .', test: 'siso-test --repo .', e2e: 'playwright test' },
    { devDependencies: { typescript: '^7.0.0', playwright: '1' } },
  ),
  '.github/workflows/ci.yml': `# heavy work waits for the queue
on:
  pull_request:
  merge_group:
jobs:
  checks:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 1 }
      - uses: actions/setup-node@v4
        with:
          cache: npm
      - run: npm ci
      - run: |
          npm run typecheck
          npm test
  e2e:
    if: github.event_name == 'merge_group'
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/setup-node@v4
        with:
          cache: npm
      - run: npm ci && npm run e2e
`,
  '.github/ci-bench.baseline.json': '{}',
  'src/index.ts': "export { add } from './add.ts';",
  'src/add.ts': 'export const add = (a: number, b: number) => a + b;',
  'e2e/home.spec.ts':
    "import { test, expect } from '@playwright/test';\ntest('home', async ({ page }) => { await page.goto('/'); await expect(page).toHaveTitle('Home'); });",
  'db/migrations/1.sql': 'create table a (id int);',
  ...many(30, REAL),
};
test('a repository in good order gets no question at all', t => {
  const report = scan(t, CLEAN, { hydrated: ['siso-fast-gates', 'siso-sqlcheck', 'siso-sandbox', 'siso-pg-proxy'] });
  assert.deepEqual([report.findings, report.clear], [[], REASON_IDS]);
  assert.match(formatReason(report), /0 of 24 questions/);
  assert.deepEqual(ids(t, {}), [], 'an empty folder');
  assert.deepEqual(
    ids(t, { 'package.json': '{ broken', [CONTRACT_FILE]: '[]', '.claude/settings.json': '7', '.github/workflows/a.yml': 'jobs:' }),
    [],
    'broken files are no crash',
  );
});

test('what init writes raises no question', t => {
  for (const profile of INIT_PROFILES) {
    const files: Files = { 'package.json': '{}' };
    const { files: written } = planInit(path => files[path] ?? null, { profile, ref: 'a'.repeat(40), branch: 'main' });
    assert.deepEqual(ids(t, { ...files, ...written }, { hydrated: ['siso-fast-gates'] }), [], profile);
  }
});

test('the largest win comes first, and evidence is cut to five places with the full count', t => {
  const slow = many(8, `${BROWSER}const b = await chromium.launch();\nawait page.goto('/x');\nawait page.waitForTimeout(500);`);
  const { findings } = scan(t, slow),
    sizes = findings.map(f => f.multiplier),
    first = findings[0];
  assert.deepEqual([findings.map(f => f.id), sizes], [['FP-11', 'FP-13', 'FP-14'], sizes.toSorted((a, b) => b - a)]);
  assert.deepEqual([first?.evidence.length, first?.evidenceCount], [5, 8]);
});

test('an import inside a string makes no browser test', t => {
  const planted = "const text = `import { chromium } from 'playwright';\\nawait page.waitForTimeout(500);`;";
  assert.deepEqual(ids(t, { 'a.test.ts': planted }), []);
});

test('a file too large to read is named, not counted as clear', t => {
  assert.deepEqual(scan(t, { 'big.test.ts': 'x'.repeat((2 << 20) + 1) }).unread, ['big.test.ts']);
});

test('a workflow is read with its events, gates and commands', () => {
  const read = readWorkflow(
    'w.yml',
    "'on':\n  push:\n    branches: [main]\n  pull_request:\n    paths:\n      - 'a/**'\n" +
      "jobs:\n  a:\n    if: >-\n      github.ref == 'x'\n    steps:\n" +
      '      - run: |\n          one\n\n          two\n      - name: x\n        run: three\n  b:\n    uses: x/y\n',
  );
  assert.deepEqual([...read.events.keys()], ['push', 'pull_request']);
  assert.deepEqual(
    read.jobs.map(({ name, line, runs }) => [name, line, runs.map(run => `${String(run.line)} ${run.text}`)]),
    [
      ['a', 8, ['13 one', '15 two', '17 three']],
      ['b', 18, []],
    ],
  );
  assert.match(read.jobs[0]?.gate ?? '', /github\.ref/);
  assert.deepEqual([...readWorkflow('w.yml', 'on:\n  - push\n  - merge_group\njobs: {}').events.keys()], ['push', 'merge_group']);
});

test('migration folders come largest first, and the cache lists tools of this platform', t => {
  assert.deepEqual(migrationDirs(['a/migrations/1.sql', 'db/migrations/1.sql', 'db/migrations/2.sql', 'fixtures/migrations/1.sql', 'x.sql']), [
    'db/migrations',
    'a/migrations',
  ]);
  const home = makeTmp(t, 'reason-home'),
    dir = join(home, '.cache/siso-ecosystem/bin'),
    here = `-${process.platform}-${process.arch}`;
  put(dir, { [`siso-sqlcheck${here}`]: '', 'siso-sandbox-other-cpu': '', 'checksums.sha256': '' });
  assert.deepEqual(hydratedTools({ HOME: home }), ['siso-sqlcheck']);
  const own = join(home, 'own');
  put(own, { [`siso-fast-gates${here}`]: '' });
  assert.deepEqual(hydratedTools({ HOME: home, SISO_ECOSYSTEM_NATIVE_DIR: own }), ['siso-fast-gates', 'siso-sqlcheck']);
});

test('siso ci reason prints a checklist, or JSON that names no path of this machine', async t => {
  const repo = makeTmp(t, 'reason-cli');
  put(repo, { 'a.test.ts': "it('x', () => {});", 'run.sh': '' });
  writeFileSync(join(repo, 'b.test.ts'), 'expect(1).toBe(1);');
  chmodSync(join(repo, 'run.sh'), 0o755);
  const run = async (...args: string[]) => {
    let out = '',
      err = '';
    const code = await ciMain(['reason', ...args], {
      repo,
      env: { HOME: repo },
      stdout: s => {
        out += s;
      },
      stderr: s => {
        err += s;
      },
    });
    return { code, out, err };
  };
  const text = await run();
  assert.equal(text.code, 0);
  assert.match(text.out, /\| FP-06 ZERO_SIGNAL_TESTS \| a\.test\.ts:1 \| 2 \|[^]*### \[ \] FP-06 [^]*Soundness guard:/);
  const json = await run('--json');
  assert.match(json.out, /^\{\n {2}"schema": "siso\.ci-reason\/1"/);
  assert.ok(!json.out.includes(repo), 'no absolute path');
  const bad = await run('--repo', join(repo, 'gone'));
  assert.deepEqual([bad.code, bad.err], [2, 'reason: --repo needs a folder\n']);
  assert.equal(
    reasonMain(['--help'], repo, {}, () => {}),
    0,
  );
});
