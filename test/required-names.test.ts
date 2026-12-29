// Main asks for `fast` and `certified` by name alone. Whatever else can answer to one of them, or cannot be read, is red.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkCacheWriters, checkMachines, checkRequiredNames } from '../packages/teeth/required-names.ts';

const OWNER = 'verify.yml';
const OWN = 'permissions:\n  contents: read\njobs:\n  fast:\n    runs-on: x\n  certified:\n    runs-on: x\n';
const HEAD = 'on: push\npermissions:\n  contents: read\n';
const red = (other: string, own = OWN): string[] =>
  checkRequiredNames(new Map([[OWNER, own], ['other.yml', other]]), OWNER).map((f) => `${f.file}: ${f.message}`);
const job = (rest: string): string => `${HEAD}jobs:\n${rest}`;

test('another workflow with names of its own is fine, however it is spaced or commented', () => {
  assert.deepEqual(red(job('  # first\n  quick: # one\n    name: Quick look (fast lane), 2 # x\n\n    permissions:\n      contents: read # why\n'
    + '      pull-requests: write\n    runs-on: x\n    steps:\n      - name: certified\n        run: |\n          fast: 1\n  last:\n    runs-on: x\n')), []);
  assert.deepEqual(red(`${HEAD}jobs:\n    wide:\n        runs-on: x\nenv:\n  A: 1\n`), []);
});

const SECOND = /a second job answers to/, NAMELESS = /put together or cannot be read/, WRITES = /could report/;
const ODD = /not written as a plain|is not a plain key/;
const PLANTS: ReadonlyArray<readonly [string, string, RegExp]> = [
  ['a second job called certified', job('  certified:\n    runs-on: x\n'), SECOND],
  ['one that shows itself as fast', job('  quick:\n    name: fast\n    runs-on: x\n'), SECOND],
  ['the name in quotes and capitals', job("  quick:\n    name: 'Certified' # x\n    runs-on: x\n"), SECOND],
  ['a name from the matrix', job('  quick:\n    name: ${{ matrix.of }}\n    runs-on: x\n'), NAMELESS],
  ['a name half from an expression', job('  quick:\n    name: certif${{ inputs.rest }}\n    runs-on: x\n'), NAMELESS],
  ['a name with an escape', job('  quick:\n    name: "certif\\x69ed"\n    runs-on: x\n'), NAMELESS],
  ['a name on the next line', job('  quick:\n    name:\n      certified\n    runs-on: x\n'), NAMELESS],
  ['a name that goes on below', job('  quick:\n    name: a\n      b\n    runs-on: x\n'), NAMELESS],
  ['a name that is an alias', job('  quick:\n    name: *who\n    runs-on: x\n'), NAMELESS],
  ['a job on one line', job('  one:\n    runs-on: x\n  certified: { runs-on: x }\n'), ODD],
  ['a job key in quotes', job('  one:\n    runs-on: x\n  "certif\\x69ed":\n    runs-on: x\n'), ODD],
  ['a job that is an alias', job('  one:\n    runs-on: x\n  certified: *one\n'), ODD],
  ['jobs merged in', job('  one:\n    runs-on: x\n  <<: *more\n'), ODD],
  ['a job key asked for with ?', job('  one:\n    runs-on: x\n  ? certified\n  : runs-on: x\n'), ODD],
  ['fields merged into a job', job('  one:\n    runs-on: x\n    <<: *more\n'), ODD],
  ['a field key in quotes', job('  one:\n    "name": certified\n    runs-on: x\n'), ODD],
  ['a workflow called from elsewhere', job('  one:\n    uses: a/b/.github/workflows/c.yml@main\n'), /calls a workflow from elsewhere/],
  ['a job whose token may write checks', job('  one:\n    permissions:\n      checks: write\n    runs-on: x\n'), WRITES],
  ['a workflow whose token may write statuses', 'permissions:\n  statuses: write\njobs:\n  one:\n    runs-on: x\n', WRITES],
  ['a token that may write everything', job('  one:\n    permissions: write-all\n    runs-on: x\n'), /cannot be read/],
  ['no word on permissions', 'jobs:\n  one:\n    runs-on: x\n', /names no permissions/],
  ['all jobs on one line', `${HEAD}jobs: { certified: { runs-on: x } }\n`, /its jobs cannot be read/],
  ['the jobs key in quotes', `${HEAD}"jobs":\n  certified:\n    runs-on: x\n`, /its jobs cannot be read/],
  ['nothing at all', '', /its jobs cannot be read/],
];
for (const [name, other, says] of PLANTS) {
  test(`red: ${name}`, () => { assert.match(red(other).join('\n'), says); });
}

test('the workflow that earns the names may not hide them either, and gives each once', () => {
  assert.match(red(job('  one:\n    runs-on: x\n'), OWN.replace('certified:\n', 'certified:\n    name: ${{ github.job }}\n')).join('\n'), NAMELESS);
  assert.match(red(job('  one:\n    runs-on: x\n'), `${OWN}  third:\n    name: certified\n    runs-on: x\n`).join('\n'), SECOND);
});

test('a workflow that no landing asks for takes two machines at most, however its matrix is written', () => {
  const machines = (strategy: string, file = 'other.yml'): string[] =>
    checkMachines(new Map([[file, job(`  build:\n    strategy:${strategy}\n    runs-on: x\n`)]]), OWNER).map((f) => f.rule);
  const matrix = '\n      matrix:\n        on: [a, b, c]';
  for (const few of [`\n      max-parallel: 2 # why${matrix}`, `${matrix}\n      max-parallel: 1`, '\n      fail-fast: false']) {
    assert.deepEqual(machines(few), [], few);
  }
  for (const many of [matrix, `\n      max-parallel: 3${matrix}`, `\n      max-parallel: 20${matrix}`, `\n      # max-parallel: 2${matrix}`,
    `\n      max-parallel: \${{ matrix.n }}${matrix}`, ' { matrix: { on: [a, b, c] } }']) {
    assert.deepEqual(machines(many), ['workflow/takes-the-machines'], many);
  }
  assert.deepEqual(machines(matrix, OWNER), []);
  assert.deepEqual(machines(`\n      max-parallel: 8${matrix}`, '.github/workflows/proved-cores.yml'), []);
  assert.deepEqual(machines(`\n      max-parallel: 9${matrix}`, '.github/workflows/proved-cores.yml'), ['workflow/takes-the-machines']);
  assert.deepEqual(machines(matrix, '.github/workflows/proved-cores.yml'), ['workflow/takes-the-machines']);
});

const PUSHED = 'on:\n  push:\n    branches: [main]\n', RUN = "github.event_name == 'push'";
/** A job with one step that uses a cache: under this condition, with these lines under `with`. */
const cached = (cond: string, paths: string, uses = 'actions/cache@5a3e # v4.2.3'): string =>
  'jobs:\n  one:\n    runs-on: x\n    steps:\n      - &it\n'
  + `        if: ${cond}\n        uses: ${uses}\n        with:\n          path: ${paths}\n          key: k\n`;
const writes = (text: string, file = OWNER): string[] => checkCacheWriters(new Map([[file, text]]), OWNER).map((f) => `${f.rule} ${f.line}`);

test('only a landing on main saves the programs that other jobs run', () => {
  const tools = '|\n            ~/.cache/siso-ci-tools', missed = `${RUN} && steps.main_tools.outputs.cache-hit != 'true'`;
  for (const ok of [cached(RUN, 'node_modules'), cached(missed, tools), cached('always()', tools, 'actions/cache/restore@5a3e'),
    cached('always()', '|\n            .out/a.json\n            # why\n            /tmp/siso-node-compile-cache'), cached('always()', '.out/ach-cache')]) {
    assert.deepEqual(writes(PUSHED + ok), [], ok);
  }
  const red = ['workflow/cache-writer 8'];
  for (const bad of [cached('always()', 'node_modules'), cached("steps.tools_cache.outputs.cache-hit != 'true'", tools, 'actions/cache/save@5a3e'),
    cached(`${RUN} || always()`, tools), cached(`!(${RUN})`, tools), cached("github.event_name == 'merge_group'", tools),
    cached('always()', tools, "'Actions/Cache@5a3e'"),
    cached('always()', '|\n            .out/a.json\n            node_modules'), cached('always()', '.out/../node_modules'),
    cached('always()', '${{ env.WHERE }}'),
    cached('always()', '|'), cached('always()', '')]) {
    assert.deepEqual(writes(PUSHED + bad), red, bad);
  }
  assert.deepEqual(writes(PUSHED + cached(RUN, tools), 'other.yml'), red, 'another workflow is not the one that saves them');
  assert.deepEqual(writes(`on:\n  push:\n    branches: ['**']\n${cached(RUN, tools)}`), red, 'a push to a branch is no landing');
});

test('in our own workflow main saves both, and to let a queue job save the tools again is red', () => {
  const own = readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8');
  assert.deepEqual(writes(own), []);
  const reads = /actions\/cache\/restore(@[0-9a-f]+ # v4\.2\.3\n {8}with:\n {10}path: \|\n {12}~\/\.cache\/siso-ci-tools)/;
  assert.equal(writes(own.replace(reads, 'actions/cache$1')).length, 1);
  assert.match(own, /if: github\.event_name == 'push' && steps\.main_tools\.outputs\.cache-hit != 'true'\n {8}uses: actions\/cache\/save@/);
});

test('verify.yml never writes caches on pull_request or merge_group runs', () => {
  const own = readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8');
  const steps = own.split(/\n(?= {6}- )/).filter((s) => /uses:\s*['"]?actions\/cache(?!\/restore@)/i.test(s));
  assert.ok(steps.length >= 2, 'expected main cache writers in verify.yml');
  for (const step of steps) {
    assert.match(step, /if:.*(?:github\.event_name == 'push'|github\.ref == 'refs\/heads\/main')/,
      `unconstrained cache writer in verify.yml:\n${step}`);
  }
});

test('tag job publishes deterministic siso-kit-runtime tarball and sha256 without folded packs', () => {
  const own = readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8');
  assert.match(own, /git archive --format=tar .*"\$RELEASE_SHA" "\$\{runtime_paths\[@\]\}" \| gzip -n > "\$RUNNER_TEMP\/siso-kit-runtime-\$v\.tar\.gz"/);
  const added = [...own.matchAll(/--add-file=(\S+)/g)].map((m) => m[1]);
  assert.deepEqual(added, ['.out/app/foundation.js', '.out/app/foundation.d.ts', '.out/app/foundation.js.sha256']);
  assert.match(own, /sha256sum "siso-kit-runtime-\$v\.tar\.gz".*"siso-kit-runtime-\$v\.tar\.gz\.sha256"/);
  assert.match(own, /"\$RUNNER_TEMP\/siso-kit-runtime-\$v\.tar\.gz\.sha256"/);
});
