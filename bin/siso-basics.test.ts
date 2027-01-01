// Tests for bin/siso-basics.ts: a pull request is planted in a real git repo and the whole report is compared.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { checkWorkflowPhysics } from '../packages/gates/v2/ci-physics.ts';
import { checkWorkflow } from '../packages/teeth/workflow-and-lint-lock.ts';
import { formatReport, runBasics } from './siso-basics.ts';
import type { RunOptions } from './siso-basics.ts';

const ROOT = join(import.meta.dirname, '..');
const PINNED = `actions/checkout@${'1'.repeat(40)}`;
const TOKEN = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
const HASH = 'a3f1c9e0b4d278651234567890abcdef1234567890abcdef1234567890abcdef';
const WF = '.github/workflows/w.yml';
const CHECKS = new Set<string>(['secrets', 'tests', 'workflows', 'hygiene', 'mistakes']);
type Files = Readonly<Record<string, string | Buffer>>;

const ME = ['-c', 'user.name=test', '-c', 'user.email=test@localhost.invalid'];
const TMP = mkdtempSync(join(tmpdir(), 'siso-basics-'));
after(() => rmSync(TMP, { recursive: true, force: true }));
let made = 0;

/** A gitleaks that answers `version`, then does this. The real one takes half a second a run, so only the secrets tests use it. */
function standIn(then: string): string {
  const bin = join(TMP, `gitleaks-${++made}`);
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = version ] && { echo 8.0.0; exit; }\n${then}\n`, { mode: 0o755 });
  return bin;
}
const FINDS_NOTHING = standIn('exit 0');

function pullRequest(base: Files, pr: Files): { repo: string; base: string } {
  const repo = join(TMP, `repo-${++made}`);
  mkdirSync(repo);
  const git = (...args: string[]): string => {
    const r = spawnSync('git', [...ME, ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (files: Files): string => {
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), body);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'x', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  const sha = commit(base);
  commit(pr);
  return { repo, base: sha };
}

/** The exit code, then every line of the report: what could not be checked, and each finding with its file and line. */
function said(opts: RunOptions): (string | number)[] {
  const r = runBasics({ gitleaksBin: FINDS_NOTHING, ...opts });
  const printed = formatReport(r);
  assert.doesNotMatch(printed, /undefined|NaN/, 'every finding says what is wrong and how to fix it');
  assert.ok(r.durationMs >= 0 && r.durationMs < 60_000 && r.errors.every((e) => printed.includes(`ERROR [could-not-check]: ${e}\n`)));
  for (const f of r.findings) assert.ok(printed.includes(`[${f.rule}] ${f.file}:${f.line}: `) && CHECKS.has(f.check));
  return [r.exit, ...r.errors, ...r.findings.map((f) => `${f.severity} ${f.rule} ${f.file}:${f.line}`)];
}

const workflow = (run: string): string => `name: ci
on:
  pull_request:
permissions:
  contents: read
env:
  TZ: UTC
jobs:
  test:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - uses: ${PINNED} # v4.2.2
        with:
          persist-credentials: false
      - run: ${run}
`;
const OLD = `name: old
on:
  pull_request:
permissions:
  contents: write
env:
  TZ: UTC
jobs:
  first:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - run: make a
  second:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - run: make b
  third:
    runs-on: ubuntu-24.04
    steps:
      - run: make c
`;
const BAD = `name: bad
# pull_request_target in a comment is not a trigger
on:
  pull_request_target: # why
permissions: write-all
jobs:
  build:
    runs-on: ubuntu-24.04
    permissions: { contents: write }
    steps:
      - uses: ./local
      - uses: "docker://alpine@sha256:${'a'.repeat(64)}"
      - uses: owner/none
      - uses: owner/tagged@v1.2.3
  release:
    if: github.event_name != 'pull_request'
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      contents: write
    steps:
      - run: 'true'
env:
  TZ: UTC
`;
const big = (n: number): string => 'x'.repeat(n);

const CASES: readonly (readonly [name: string, base: Files, pr: Files, want: readonly (string | number)[], opts?: Partial<RunOptions>])[] = [
  ['tests: one that nothing runs fails when it is new and warns when it is old',
    { 'old_test.py': '' }, { 'pkg/test_new.py': '' },
    [1, 'warning tests/existing-orphan old_test.py:1', 'error tests/new-orphan pkg/test_new.py:1']],
  ['tests: a waiver with an owner and a reason counts, one without does not',
    {},
    { 'a/test_a.py': '', 'b/test_b.py': '', 'manual-tools.json': '[{"path":"a/test_a.py","owner":"qa","reason":"needs a device"},{"path":"b/test_b.py"}]' },
    [1, 'error tests/new-orphan b/test_b.py:1', 'error tests/waiver-invalid manual-tools.json:1']],
  ['tests: a bad waiver from before is a warning',
    { 'manual-tools.json': '{' }, { 'a.txt': '' }, [0, 'warning tests/waiver-invalid manual-tools.json:1']],
  ['tests: pytest through make, go, swift, a shell script, unittest discover and a node glob all count as run',
    {
      Makefile: 'check:\n\tpython3 -m pytest py/\n',
      [WF]: `${workflow('make check')}${['go test ./...', 'swift test', 'bash scripts/smoke.test.sh', 'python3 -m unittest discover -s unit',
        'node --test "js/*.test.js"'].map((run) => `      - run: ${run}\n`).join('')}`,
    },
    { 'py/test_a.py': '', 'unit/test_b.py': '', 'cmd/app_test.go': '', 'Tests/AppTests.swift': '', 'scripts/smoke.test.sh': '', 'js/a.test.js': '' },
    [0]],
  ['tests: a runner that picks its files while it runs is "cannot tell", never a failure',
    { [WF]: workflow('bash run_tests.sh'), 'run_tests.sh': 'pytest $SELECTED_TESTS\n' }, { 'test_dyn.py': '' }, [0, 'info tests/cannot-tell test_dyn.py:1']],
  ['tests: a script that walks folders but has nothing to do with tests is not a runner',
    { 'package.json': '{"scripts":{"mcp":"node server.mjs --self-test"}}', 'server.mjs': 'for (const f of readdirSync("latest")) serve(`${f}.spec.json`)\n' },
    { 'test_new.py': '' },
    [1, 'error tests/new-orphan test_new.py:1']],
  ['tests: a runner that reads a list runs what the list says',
    { [WF]: workflow('python3 run_all.py'), 'run_all.py': 'json.load(open("list.json"))\n', 'list.json': '["t/test_known.py"]', 't/test_known.py': '' },
    { 't/test_new.py': '' }, [1, 'error tests/new-orphan t/test_new.py:1']],
  ['tests: when that runner walks folders too, the list is its exceptions',
    { [WF]: workflow('python3 run_all.py'), 't/test_known.py': '', 'list.json': '["t/test_known.py"]',
      'run_all.py': 'json.load(open("list.json")); Path("t").glob("test_*.py")\n' },
    { 't/test_new.py': '' }, [0, 'info tests/cannot-tell t/test_new.py:1']],

  ['workflows: a clean one passes, and running node asks for a compile cache', {}, { [WF]: workflow('npm test') }, [0]],
  ['workflows: only in a TypeScript repo', { 'a.ts': '' }, { [WF]: workflow('npm test') }, [1, `error ci-physics/missing-compile-cache ${WF}:9`]],
  ['workflows: a job that calls a shared workflow may not have a timeout, so none is asked for', {},
    { [WF]: `name: b\non:\n  pull_request:\npermissions:\n  contents: read\njobs:\n  b:\n    uses: o/r/.github/workflows/b.yml@${'1'.repeat(40)}\n` }, [0]],
  ['workflows: a slow job is named, not blocked', {}, { [WF]: workflow('make').replace('minutes: 10', 'minutes: 45') },
    [0, `warning ci-physics/pr-slow-tier ${WF}:11`]],
  ['workflows: only what the pull request touched is its fault',
    { [WF]: OLD },
    { [WF]: OLD.replace('make a', 'make a2').replace('minutes: 10\n', 'minutes: 10\n    permissions:\n      contents: write\n    env:\n      access: write\n')
      .replace('make b\n', 'make b\n      - uses: actions/setup-node@v4\n      - uses: owner/tagged@v1.2.3\n') },
    [1, `error ci-physics/floating-action-ref ${WF}:23`, `error workflows/unpinned-action ${WF}:24`, `warning workflows/missing-timeout ${WF}:9`,
      `error workflows/pr-write-permission ${WF}:18`]],
  ['workflows: everything in a new one is', {}, { [WF]: BAD },
    [1, `error ci-physics/floating-action-ref ${WF}:13`, `error workflows/pull-request-target ${WF}:4`, `error workflows/unpinned-action ${WF}:14`,
      `error workflows/pr-write-permission ${WF}:5`, `error workflows/missing-timeout ${WF}:7`, `error workflows/pr-write-permission ${WF}:9`]],
  ['workflows: one that no pull request starts may write', {}, { [WF]: BAD.replaceAll('pull_request_target', 'push') },
    [1, `error ci-physics/floating-action-ref ${WF}:13`, `error workflows/unpinned-action ${WF}:14`, `error workflows/missing-timeout ${WF}:7`]],
  ...([['on:\n\tx: 1\n', 'leading tab indentation (invalid YAML)'], ['on:\n\0', 'binary content (contains NUL byte)'], ['\n', 'empty workflow file'],
    [Buffer.from('on:\xff', 'latin1'), 'invalid UTF-8 encoding'], ['name: x\n', 'missing top-level on: or jobs: section']] as const)
    .map(([body, why]) => [`workflows: ${why} is "could not check", not a pass`, {}, { [WF]: body },
      [2, `workflows: unreadable workflow ${WF}: ${why}`]] as const),

  ['hygiene: conflict markers are found on their own line, in any file name, and an underlined heading is not one',
    {}, { 'ghi chú.txt': 'one\n++ two\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n', 'a b.md': 'Title\n=======\n' },
    [1, ...[3, 5, 7].map((n) => `error hygiene/conflict-marker ghi chú.txt:${n}`)]],
  ['hygiene: a big new file fails, a big old one may grow a little, and a lockfile may be any size',
    { 'map.tsv': big(200), 'dump.sql': big(200), 'same.bin': big(200) },
    { 'new.bin': big(101), 'fits.bin': big(100), 'web/uv.lock': big(900), 'map.tsv': big(300), 'dump.sql': big(301) },
    [1, 'error hygiene/blob-size dump.sql:1', 'warning hygiene/existing-blob-size map.tsv:1', 'error hygiene/blob-size new.bin:1'], { blobCap: 100 }],
  ['report mode names the same things and passes', {}, { 'new.bin': big(101) }, [0, 'error hygiene/blob-size new.bin:1'], { blobCap: 100, mode: 'report' }],
];
for (const [name, base, pr, want, opts] of CASES) test(name, () => assert.deepEqual(said({ ...pullRequest(base, pr), ...opts }), want));

for (const name of ['basics.yml', 'mistakes.yml']) test(`${name} follows the rules it checks`, () => {
  const at = `.github/workflows/${name}`, wf = readFileSync(join(ROOT, at), 'utf8');
  assert.deepEqual(checkWorkflowPhysics(at, wf), []);
  const forOurRepo = new Set(['workflow/missing-test', 'workflow/missing-verify', 'workflow/missing-typecheck', 'workflow/prove-live']);
  assert.deepEqual(checkWorkflow(at, wf, null).filter((f) => !forOurRepo.has(f.rule)), []);
});

test('basics.yml keeps its engine out of the repo it scans, and never starts a program from a fork', () => {
  const wf = readFileSync(join(ROOT, '.github', 'workflows', 'basics.yml'), 'utf8');
  assert.match(wf, /mv \.siso-basics-engine "\$RUNNER_TEMP\/siso-basics-engine"\n\s+node "\$RUNNER_TEMP\//);
  assert.match(wf, /if: [^\n]*head\.repo\.full_name == github\.repository\n(?:\s+[^\n]+\n){2,4}\s+run: [^\n]*siso-drills\.ts/);
});

test('secrets: the real gitleaks finds a new token, even in a data file, and leaves hashes and old commits alone', () => {
  const pr = pullRequest({ 'old.txt': `token=${TOKEN}\n` },
    { 'app.py': `import os\nTOKEN = "${TOKEN}"\n`, 'events.jsonl': `{"hash":"${HASH}","token":"${HASH}"}\n{"key":"${TOKEN}"}\n` });
  const r = runBasics(pr);
  assert.deepEqual([r.exit, r.errors], [1, []]);
  assert.deepEqual(r.findings.map((f) => `${f.rule} ${f.file}:${f.line}`).toSorted(), ['secrets/github-pat app.py:2', 'secrets/github-pat events.jsonl:2']);
  assert.ok(!JSON.stringify([r, formatReport(r)]).includes(TOKEN), 'the secret itself is never repeated');
  assert.equal(runBasics({ ...pullRequest({ 'old.txt': `token=${TOKEN}\n` }, { 'events.jsonl': `{"hash":"${HASH}"}\n` }) }).exit, 0);
});

test('secrets: a scanner that is missing, breaks or answers nonsense is "could not check", never a pass', () => {
  const pr = pullRequest({}, { 'a.txt': 'ok\n' });
  const none = join(TMP, 'no-such-gitleaks');
  assert.deepEqual(said({ ...pr, gitleaksBin: none }), [2, `secrets: gitleaks binary unavailable (${none})`]);
  assert.deepEqual(said({ ...pr, gitleaksConfig: none }), [2, `secrets: gitleaks config not found: ${none}`]);
  assert.deepEqual(said({ ...pr, gitleaksBin: standIn('echo broken >&2; exit 3') }), [2, 'secrets: gitleaks failed (exit 3): broken']);
  assert.deepEqual(said({ ...pr, gitleaksBin: standIn('echo junk; exit 9') }), [2, 'secrets: gitleaks returned exit 9 with unreadable report']);
  assert.deepEqual(said({ ...pr, gitleaksBin: standIn('echo "[]"; exit 9') }), [2, 'secrets: gitleaks returned empty/invalid findings array']);
  assert.match(String(said({ ...pr, gitleaksBin: standIn('echo "[{"; exit 9') })[1]), /^secrets: invalid gitleaks JSON \(.+\)$/);
  assert.deepEqual(said({ ...pr, gitleaksBin: standIn('echo "[{}]"; exit 9') }), [1, 'error secrets/secret unknown:1']);
  const crash = said({ ...pullRequest({}, { 'test_new.py': '' }), gitleaksBin: 'not\0a path' });
  assert.match(String(crash[1]), /^secrets: crashed: /);
  assert.deepEqual([crash[0], ...crash.slice(2)], [2, 'error tests/new-orphan test_new.py:1'], 'the other checks still ran');
});

test('a mistake we already paid for warns or refuses by how often its rule was right, and only where this change touched it', () => {
  const lock = 'ALTER TABLE a ALTER COLUMN b SET NOT NULL;\n', old = 'await fetch(\n  one,\n  { method },\n);\n';
  const pr = pullRequest({ 'src/a.js': old, 'src/b.js': old }, {
    'src/a.js': `${old}\nawait fetch(two);\n`, 'src/b.js': old.replace('one', 'other'), 'src/ok.js': 'await fetch(url, { signal });\n',
    'db/migrations/2.sql': lock, 'tests/fixtures/migrations/3.sql': lock,
    'src/start.mjs': 'if (process.argv[1] === import.meta.filename) main();\n', 'src/often-wrong.js': 'setInterval(async () => { await send(); }, 5);\n',
  });
  assert.deepEqual(said(pr), [1, 'error mistakes/locks-the-table db/migrations/2.sql:1', 'warning mistakes/no-time-limit src/a.js:6',
    'warning mistakes/no-time-limit src/b.js:1', 'error mistakes/never-starts src/start.mjs:1']);
});

test('promoted lessons warn until graduated to block, then refuse a change', () => {
  const warnOnly = pullRequest({}, {
    'src/pages.ts': 'async function f() { let cursor; do { const p = await list(cursor); cursor = p.next; } while (cursor); }\n',
  });
  assert.deepEqual(said({ ...warnOnly, only: 'mistakes', gitleaksBin: 'missing' }), [0, 'warning mistakes/lesson/paging-without-end src/pages.ts:1']);

  const graduatedBlock = pullRequest({}, {
    'src/job.ts': 'export function run(items: string[]) { items.forEach(async (item) => { await save(item); }); }\n',
  });
  assert.deepEqual(
    said({ ...graduatedBlock, only: 'mistakes', gitleaksBin: 'missing' }),
    [1, 'error mistakes/lesson/async-foreach-dropped src/job.ts:1'],
  );
});

test('one check alone, for a repository with checks of its own, reads the change from git and not from the folder', () => {
  const pr = pullRequest({}, { 'src/start.mjs': 'if (process.argv[1] === import.meta.filename) main();\n', 'test_new.py': '', 'a.txt': `${TOKEN}\n` });
  rmSync(join(pr.repo, 'src/start.mjs'));
  assert.deepEqual(said({ ...pr, only: 'mistakes', gitleaksBin: 'missing' }), [1, 'error mistakes/never-starts src/start.mjs:1']);
  const cli = [join(ROOT, 'bin', 'siso-basics.ts'), '--repo', pr.repo, '--base', pr.base, '--only'];
  const run = (only: string) => spawnSync(process.execPath, [...cli, only], { encoding: 'utf8' });
  assert.equal(run('mistakes').status, 1);
  assert.deepEqual([run('nothing').status, run('nothing').stderr], [2, 'siso-basics: --only must be one of secrets, tests, workflows, hygiene, mistakes\n']);
});

test('a repo, base or history that cannot be read is "could not check", also in report mode', () => {
  const { repo, base } = pullRequest({}, { 'a.txt': 'ok\n' });
  const gone = 'deadbeef'.repeat(5);
  assert.deepEqual(said({ repo, base: gone, mode: 'report' }), [2, `cannot resolve --base commit "${gone}" in ${repo}`]);
  assert.deepEqual(said({ repo: join(TMP, 'nowhere'), base }), [2, `--repo ${join(TMP, 'nowhere')} is not a directory`]);
  assert.deepEqual(said({ repo: TMP, base }), [2, `cannot resolve HEAD commit in ${TMP}`]);
  const apart = spawnSync('git', [...ME, 'commit-tree', '-m', 'apart', `${base}^{tree}`], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  assert.deepEqual(said({ repo, base: apart }), [2, `cannot compute merge-base between ${apart} and HEAD (shallow clone?)`]);
});

test('the command: exit codes, the JSON report, the summary for GitHub, and a wrong flag says how to call it', async () => {
  const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`many/test_${i}.py`, '']));
  const { repo, base } = pullRequest({ 'test_old.py': '' }, { 'new.bin': big(101) });
  const crowd = pullRequest({}, many);
  mkdirSync(join(TMP, 'bin'));
  writeFileSync(join(TMP, 'bin', 'gitleaks'), readFileSync(FINDS_NOTHING), { mode: 0o755 });
  const run = (...args: string[]): Promise<{ code: number | string; out: string; err: string }> => new Promise((done) => {
    const env = { ...process.env, PATH: `${join(TMP, 'bin')}:${process.env['PATH'] ?? ''}` };
    execFile(process.execPath, [join(ROOT, 'bin', 'siso-basics.ts'), ...args], { env }, (e, out, err) => { done({ code: e?.code ?? 0, out, err }); });
  });
  const summary = join(TMP, 'summary.md');
  const [found, json, noConfig, crowded, noBase, mode, cap, flag] = await Promise.all([
    run('--repo', repo, '--base', base, '--blob-cap', '100', '--summary', summary),
    run('--repo', repo, '--base', base, '--blob-cap', '100', '--json', '--mode', 'report'),
    run('--repo', repo, '--base', base, '--gitleaks-config', join(TMP, 'none.toml'), '--summary', `${summary}.2`),
    run('--repo', crowd.repo, '--base', crowd.base, '--summary', `${summary}.3`),
    run('--repo', repo), run('--base', base, '--mode', 'loud'), run('--base', base, '--blob-cap', '0'), run('--nope'),
  ]);
  assert.equal(found.code, 1, found.err);
  assert.match(found.out, /^WARN \[tests\/existing-orphan\] test_old\.py:1: .+\n {2}fix: .+\nFAIL \[hygiene\/blob-size\] new\.bin:1: 101 bytes/);
  assert.match(found.out, /\nsiso-basics: FAIL \(1 error, 1 warning, 0 cannot-tell, 0 checker error, \d+ ms\)\n$/);
  const page = (n = ''): string[] => readFileSync(`${summary}${n}`, 'utf8').split('\n');
  assert.deepEqual(page().slice(0, 6), ['## siso-basics: FAIL', '', 'Errors: **1** · Warnings: **1** · Cannot tell: **0** · Could not check: **0**', '',
    '| Level | Rule | Location | Problem | Fix |', '|---|---|---|---|---|']);
  assert.match(page()[7] ?? '', /^\| error \| `hygiene\/blob-size` \| `new\.bin:1` \| 101 bytes.+ \| .+ \|$/);
  assert.equal(noConfig.code, 2);
  assert.deepEqual([page('.2')[0], page('.2')[4]], ['## siso-basics: COULD-NOT-CHECK',
    `- **ERROR:** secrets: gitleaks config not found: ${join(TMP, 'none.toml')}`]);
  assert.equal(crowded.code, 1);
  assert.deepEqual([page('.3').filter((l) => l.startsWith('| error ')).length, ...page('.3').slice(-3)], [50, '', '...and 1 more in the job log.', '']);
  assert.equal(json.code, 0, json.err);
  assert.match(json.out, /"schema": "siso\.basics\/1"[^]*"mode": "report"[^]*"rule": "hygiene\/blob-size"/);
  const refusals = [[noBase, '--base SHA is required\nusage: '], [mode, '--mode must be block or report'],
    [cap, '--blob-cap must be a positive integer'], [flag, "'--nope'"]] as const;
  for (const [r, why] of refusals) assert.ok(r.code === 2 && r.err.includes(why), r.err);
});
