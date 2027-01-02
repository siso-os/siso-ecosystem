// Catches: a package with green tests that nothing imports, offers or runs; a test, a comment, a list or another orphan that vouches for one;
// a command that CI never runs passing for a wired one; and an allowance that has no end or is past it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import { auditUnwired, problemsOf, toMarkdown, type PackageWiring } from './unwired-ferraris.ts';

const DAY = '2026-12-29', BIN = join(KIT_ROOT, 'packages/wiring-gate/bin/siso-unwired-audit.ts');
const DOOR = 'export const run = () => 1;\n', FLOW = '.github/workflows/ci.yml';
/** `a` has a caller in an app; the other packages of a test are what it plants. */
const BASE = {
  'package.json': '{"name":"@x/repo","scripts":{}}', 'packages/a/index.ts': DOOR,
  'apps/web/main.ts': "import { run } from '../../packages/a/index.ts';\nrun();\n",
};
const ORPHAN = {
  'packages/lone/index.ts': DOOR,
  'packages/lone/foo.test.ts': "import { test } from 'node:test';\nimport './index.ts';\ntest('works', () => {});\n",
};
const step = (...run: string[]): string => `jobs:\n  a:\n    steps:\n${run.map((r) => `      - run: ${r}\n`).join('')}`;
function repo(t: TestContext, more: Record<string, string> = {}): string {
  const at = makeTmp(t, 'unwired');
  put(at, { ...BASE, ...more });
  return at;
}
function row(root: string, name: string): PackageWiring {
  const found = auditUnwired(root, DAY).packages.find((p) => p.name === name);
  assert.ok(found, name);
  return found;
}
const cli = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 30_000 });

test('a package that an app imports is consumer-used, and --strict exits 0', (t) => {
  const root = repo(t);
  assert.deepEqual(row(root, 'a'), { name: 'a', status: 'consumer-used', code: ['apps/web/main.ts'], cli: [], ci: [], synthetic: [] });
  assert.equal(cli(root, '--strict').status, 0);
});

test('a package plugged into bin/foundation.ts (app.ts) is runtime-plug', (t) => {
  const root = repo(t, {
    'bin/foundation.ts': 'export const boot = () => 1;\n',
    'packages/plug/app.ts': 'export const register = () => 1;\n',
  });
  assert.deepEqual(row(root, 'plug'), {
    name: 'plug', status: 'runtime-plug', code: ['bin/foundation.ts (app.ts)'], cli: [], ci: [], synthetic: [],
  });
});

test('a planted orphan with a passing test is unused, and only --strict exits 1', (t) => {
  const root = repo(t, ORPHAN);
  assert.equal(spawnSync(process.execPath, ['--test', join(root, 'packages/lone/foo.test.ts')], { timeout: 30_000 }).status, 0, 'its own test is green');
  assert.deepEqual(row(root, 'lone'), { name: 'lone', status: 'unused', code: [], cli: [], ci: [], synthetic: [] });
  assert.equal(cli(root).status, 0);
  const strict = cli(root, '--strict');
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /packages\/lone: unused/);
});

test('a command that CI never runs is unused (CLI-only), and runtime-plug once a real workflow runs it', (t) => {
  const tool = { 'packages/tool/index.ts': DOOR, 'bin/tool.ts': "import { run } from '../packages/tool/index.ts';\nrun();\n" };
  assert.deepEqual(row(repo(t, tool), 'tool'), { name: 'tool', status: 'unused', code: [], cli: ['bin/tool.ts'], ci: [], synthetic: [] });
  assert.equal(cli(repo(t, tool), '--strict').status, 0);
  const wired = row(repo(t, { ...tool, [FLOW]: step('node bin/tool.ts --all') }), 'tool');
  assert.equal(wired.status, 'runtime-plug');
  assert.deepEqual(wired.ci, ['ci.yml']);
});

test('a package only called by a synthetic self-test in flywheel-nightly.yml is synthetic-only, not wired', (t) => {
  const syntheticWorkflow = [
    'jobs:',
    '  engines:',
    '    steps:',
    '      - name: synthetic self-test on made-up JSON',
    '        run: |',
    '          set -eu',
    '          printf \'%s\' \'{"ok":true,"note":"a; b"}\' > "$RUNNER_TEMP/fake-ok.json"',
    '          node packages/synth/bin/siso-synth.ts --config "$RUNNER_TEMP/fake-ok.json" > "$RUNNER_TEMP/report.json"',
    '      - name: example fixture self-test',
    '        run: node packages/ex/bin/siso-ex.ts --map packages/ex/example/map.json',
    '      - name: real check writing output to temp',
    '        run: node packages/real/bin/siso-real.ts --repo . > "$RUNNER_TEMP/real-out.json"',
  ].join('\n');
  const root = repo(t, {
    'packages/synth/bin/siso-synth.ts': DOOR,
    'packages/synth/index.ts': "import '../dep/index.ts';\nexport const run = () => 1;\n",
    'packages/dep/index.ts': DOOR,
    'packages/ex/bin/siso-ex.ts': DOOR,
    'packages/real/bin/siso-real.ts': DOOR,
    '.github/workflows/flywheel-nightly.yml': syntheticWorkflow,
  });
  assert.deepEqual(row(root, 'synth'), {
    name: 'synth', status: 'synthetic-only', code: [], cli: [], ci: [], synthetic: ['flywheel-nightly.yml'],
  });
  assert.deepEqual(row(root, 'ex'), {
    name: 'ex', status: 'synthetic-only', code: [], cli: [], ci: [], synthetic: ['flywheel-nightly.yml'],
  });
  assert.equal(row(root, 'dep').status, 'unused', 'a synthetic-only package must not propagate consumer-used to its imports');
  assert.deepEqual(row(root, 'real'), {
    name: 'real', status: 'runtime-plug', code: [], cli: [], ci: ['flywheel-nightly.yml'], synthetic: [],
  });
});

test('a test, a comment, a string, a list and another orphan are no callers', (t) => {
  const root = repo(t, {
    ...ORPHAN, 'packages/twin/index.ts': "import '../lone/index.ts';\n", 'packages/lone/more.ts': "import '../twin/index.ts';\n",
    'packages/a/a.test.ts': "import '../lone/index.ts';\n",
    'apps/web/old.ts': "// import '../../packages/lone/index.ts';\nconst s = \"import '../../packages/lone/index.ts'\";\n",
    'bin/list.ts': "const known = new Set(['packages/lone/index.ts']);\n",
    [FLOW]: `${step('node --test packages/lone/foo.test.ts')}      # node packages/lone/index.ts\n    paths: ['packages/lone/**']\n`,
  });
  assert.deepEqual(['lone', 'twin'].map((name) => row(root, name).status), ['unused', 'unused']);
});

test('CI is followed through npm scripts, folded steps, files in bin/ and one verb of a dispatcher', (t) => {
  const root = repo(t, {
    'package.json': '{"scripts":{"verify":"TZ=UTC node bin/check.ts","go":"node packages/s/main.ts",'
      + '"idle":"node packages/i/main.ts","r":"node packages/r/main.ts"}}',
    'bin/check.ts': "const TOOL = 'packages/k/main.ts';\nconst steps = [[NODE, TOOL]];\n",
    'bin/x.ts': "switch (verb) {\n  case 'one': return runNode('packages/v1/main.ts');\n  case 'two': return runNode('packages/v2/main.ts');\n}\n",
    [FLOW]: step('npm run go', 'node --run r', 'git ls-files | xargs -0 node packages/w/main.ts --check', 'node bin/x.ts one',
      '>-\n          set -e &&\n          node --strict\n          packages/f/main.ts', 'node bin/x.ts'),
    ...Object.fromEntries(['s', 'i', 'k', 'v1', 'v2', 'f', 'r', 'w'].map((n) => [`packages/${n}/main.ts`, DOOR])),
  });
  assert.deepEqual(['s', 'k', 'v1', 'f'].map((n) => row(root, n).ci), [['ci.yml'], ['npm run verify'], ['ci.yml'], ['ci.yml']]);
  assert.deepEqual(['r', 'w'].map((n) => row(root, n).ci), [['ci.yml'], ['ci.yml']]);
  assert.deepEqual(['i', 'v2'].map((n) => row(root, n).status), ['unused', 'unused']);
});

test('a workspace name and a reason to stand alone count; an empty reason does not', (t) => {
  const root = repo(t, {
    'packages/named/package.json': '{"name":"@x/named"}', 'apps/web/n.ts': "import '@x/named/deep';\n",
    'packages/alone/package.json': '{"siso":{"standalone":"copied into other repos"}}', 'packages/mute/package.json': '{"siso":{"standalone":" "}}',
  });
  assert.deepEqual(['named', 'alone', 'mute'].map((n) => row(root, n).status), ['consumer-used', 'consumer-used', 'unused']);
});

test('an allowance holds until its date; expired, undated, unreal and far-off ones fail closed', (t) => {
  const rows = auditUnwired(repo(t, ORPHAN), DAY).packages;
  const said = (entry: unknown, name = 'lone'): string => problemsOf(rows, { [name]: entry }, DAY).join('\n');
  assert.equal(said({ reviewBy: DAY }), '');
  assert.match(said({ reviewBy: '2026-12-28' }), /expired on 2026-12-28/);
  assert.match(said({ reviewBy: '2026-12-28' }, 'a'), /a expired/, 'even when its package is wired by now');
  assert.match(said({ reviewBy: '2027-02-30' }), /not a date/);
  assert.match(said({ reviewBy: '2099-01-01' }), /more than 14 days/);
  for (const entry of [{}, 'yes', null, { consumer: 'x/y:z' }]) assert.match(said(entry), /no reviewBy date/);
  assert.match(said({ reviewBy: DAY }, 'lone/index.ts'), /unused/, 'an allowance for a module is not one for its package');
  const root = repo(t, { ...ORPHAN, 'wiring-allowlist.json': '{"lone":{"reviewBy":"2020-01-01"}}' });
  assert.equal(cli(root, '--strict').status, 1);
});

test('nothing to read, a broken manifest and two formats exit 2; --json and --markdown name every package', (t) => {
  assert.equal(cli(makeTmp(t, 'unwired-empty'), '--strict').status, 2);
  assert.equal(cli(repo(t, { 'package.json': '{' }), '--strict').status, 2);
  const root = repo(t, ORPHAN);
  assert.equal(cli(root, '--json', '--markdown').status, 2);
  const report = auditUnwired(root, DAY);
  assert.deepEqual(report.counts, { 'runtime-plug': 0, 'consumer-used': 1, 'synthetic-only': 0, unused: 1 });
  assert.match(toMarkdown(report), /\| lone \| unused \| - \| - \| - \| - \|/);
  assert.match(cli(root, '--json').stdout, /"schema": "siso\.unwired-audit\/2"/);
});

test('this repo has no orphan without an allowance and honestly flags synthetic-only packages', () => {
  const report = auditUnwired(KIT_ROOT, DAY);
  assert.deepEqual(report.problems.filter((p) => p.includes('nothing imports, offers or runs it')), []);
  const folders = readdirSync(join(KIT_ROOT, 'packages'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  assert.deepEqual(report.packages.map((p) => p.name).toSorted(), folders.toSorted(), 'every package is judged');
  for (const name of ['compliance-os', 'identity-os', 'screen-map']) {
    const pkg = report.packages.find((p) => p.name === name);
    assert.ok(pkg, name);
    assert.equal(pkg.status, 'synthetic-only', `${name} must be flagged synthetic-only, not wired`);
  }
  assert.equal(report.packages.find((p) => p.name === 'finops-os')?.status, 'runtime-plug', 'finops-os is wired as a runtime-plug');
  assert.equal(report.packages.find((p) => p.name === 'comms-gate')?.status, 'consumer-used', 'comms-gate is wired into foundation.js');
});
