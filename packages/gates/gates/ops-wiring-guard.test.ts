// ops-wiring-guard.test.ts: unit & CLI tests for the zero-orphan operational script gate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  judgeOpsWiring,
  OPS_WIRING_SCHEMA,
  opsWiringMain,
  parseOpsWiringBaseline,
  scanOpsWiring,
  type OpsWiringBaseline,
  type OpsWiringOptions,
} from './ops-wiring-guard.ts';

const EMPTY: OpsWiringBaseline = { schema: OPS_WIRING_SCHEMA, entries: [] };

const scanTree = (files: readonly string[], sources: Readonly<Record<string, string>>, opts?: OpsWiringOptions) =>
  scanOpsWiring([...files, ...Object.keys(sources)], (file) => sources[file] ?? '', opts);

test('detects unreferenced ops dirs and direct scripts while ignoring tests and fixtures', () => {
  const files = [
    'ops/orphan-job/run.ts',
    'ops/orphan-job/run.test.ts',
    'scripts/unwired.sh',
    'scripts/fixtures/sample.ts',
    'ops/notes/README.md',
  ];
  const found = scanTree(files, {});
  assert.deepEqual(found, [
    { kind: 'ops-dir', path: 'ops/orphan-job/' },
    { kind: 'ops-script', path: 'scripts/unwired.sh' },
  ]);
  for (const ext of ['ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'sh', 'py', 'rs']) {
    assert.deepEqual(scanTree([`ops/fresh/nested/job.${ext}`], {}), [{ kind: 'ops-dir', path: 'ops/fresh/' }]);
  }
});

test('recognizes package.json scripts, active workflows, systemd units, docs, allowlists, and transitive calls', () => {
  const files = [
    'ops/from-pkg/run.ts',
    'ops/from-workflow/run.ts',
    'ops/from-systemd/daemon.sh',
    'ops/from-docs/tool.py',
    'ops/allowlisted/entry.ts',
    'ops/transitive/helper.ts',
    'ops/disabled-job/run.ts',
    'ops/disabled-step/run.ts',
    'ops/commented/run.ts',
    'ops/only-tested/run.ts',
    'scripts/bin-tool.ts',
    'scripts/orphan.ts',
  ];
  const sources: Record<string, string> = {
    'package.json': JSON.stringify({
      bin: { tool: './scripts/bin-tool.ts' },
      scripts: { job: 'node ops/from-pkg/run.ts' },
    }),
    'ops/from-pkg/run.ts': "import '../transitive/helper.ts';\nconst next = 'ops/transitive/helper.ts';\n// ops/commented/run.ts",
    'ops/only-tested/run.test.ts': "import './run.ts'; const ref = 'ops/only-tested/run.ts';",
    '.github/workflows/ci.yml': [
      'on: push',
      'jobs:',
      '  disabled_job:',
      '    if: false',
      '    steps:',
      '      - run: node ops/disabled-job/run.ts',
      '  active_job:',
      '    steps:',
      '      - run: node ops/disabled-step/run.ts',
      '        if: false',
      '      - run: |',
      '          # node ops/commented/run.ts',
      '          node ops/from-workflow/run.ts',
    ].join('\n'),
    'systemd/worker.service': '[Service]\nExecStart=/usr/bin/env bash ops/from-systemd/daemon.sh\n',
    'docs/runbook.md': 'Run `python3 ops/from-docs/tool.py` during maintenance.\n',
  };

  const found = scanTree(files, sources, { allowlist: ['ops/allowlisted/**'] });
  assert.deepEqual(found, [
    { kind: 'ops-dir', path: 'ops/commented/' },
    { kind: 'ops-dir', path: 'ops/disabled-job/' },
    { kind: 'ops-dir', path: 'ops/disabled-step/' },
    { kind: 'ops-dir', path: 'ops/only-tested/' },
    { kind: 'ops-script', path: 'scripts/orphan.ts' },
  ]);

  // Disabling docs removes ops/from-docs/ from live callers.
  const noDocs = scanTree(files, sources, { allowlist: ['ops/allowlisted/**'], includeDocs: false });
  assert.ok(noDocs.some((f) => f.path === 'ops/from-docs/' && f.kind === 'ops-dir'));
});

test('strict npm mode follows only npm script chains invoked by live workflows/registries', () => {
  const files = ['ops/live/run.ts', 'ops/unused-npm/run.ts'];
  const sources: Record<string, string> = {
    'package.json': JSON.stringify({
      scripts: {
        outer: 'npm run inner',
        inner: 'node ops/live/run.ts',
        dead: 'node ops/unused-npm/run.ts',
      },
    }),
    '.github/workflows/ci.yml': 'on: push\njobs:\n  ci:\n    steps:\n      - run: npm run outer\n',
  };
  const found = scanTree(files, sources, { requireLiveWorkflowForNpmScripts: true });
  assert.deepEqual(found, [{ kind: 'ops-dir', path: 'ops/unused-npm/' }]);
});

test('optional checkTests mode flags unwired ops tests and heavy tests', () => {
  const files = ['ops/a/check.test.ts', 'ops/b/unwired.test.ts', 'packages/x/load.heavy.ts'];
  const sources: Record<string, string> = {
    'ops/ci/verify.ts': "const suites = ['ops/a/*.test.ts'];",
  };
  const found = scanTree(files, sources, {
    ignoreDirs: ['ci', 'fixtures'],
    registryFiles: ['ops/ci/verify.ts'],
    checkTests: true,
  });
  assert.deepEqual(found, [
    { kind: 'ops-test', path: 'ops/b/unwired.test.ts' },
    { kind: 'heavy-test', path: 'packages/x/load.heavy.ts' },
  ]);
});

test('baseline validation fails closed on bad schema, bad kind, or duplicate entries', () => {
  assert.throws(() => parseOpsWiringBaseline('{"entries":[]}'), /siso\.ops-wiring\/1/);
  assert.throws(() => parseOpsWiringBaseline(JSON.stringify({ schema: OPS_WIRING_SCHEMA, entries: [null] })), /invalid finding/);
  assert.throws(
    () => parseOpsWiringBaseline(JSON.stringify({ schema: OPS_WIRING_SCHEMA, entries: [{ kind: 'bogus', path: 'ops/a/' }] })),
    /invalid finding/,
  );
  const dup = { kind: 'ops-dir', path: 'ops/a/' };
  assert.throws(
    () => parseOpsWiringBaseline(JSON.stringify({ schema: OPS_WIRING_SCHEMA, entries: [dup, dup] })),
    /duplicate finding/,
  );

  const held: OpsWiringBaseline = { schema: OPS_WIRING_SCHEMA, entries: [{ kind: 'ops-dir', path: 'ops/old/' }] };
  const judgement = judgeOpsWiring([], held);
  assert.equal(judgement.ok, false);
  assert.deepEqual(judgement.fresh, []);
  assert.deepEqual(judgement.stale, held.entries);
});

test('CLI catches unwired scripts, refuses baseline growth, and shrinks cleanly with --rebaseline', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ops-wiring-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q');

  mkdirSync(join(dir, 'ops/new-job'), { recursive: true });
  mkdirSync(join(dir, 'ops/ci'), { recursive: true });
  writeFileSync(join(dir, 'ops/new-job/run.ts'), 'export const x = 1;\n');
  const baselineFile = join(dir, 'ops/ci/ops-wiring.baseline.json');
  const initialBaseline = JSON.stringify({
    schema: OPS_WIRING_SCHEMA,
    entries: [{ kind: 'ops-dir', path: 'ops/deleted-job/' }],
  }, null, 2);
  writeFileSync(baselineFile, `${initialBaseline}\n`);
  git('add', '-A');

  const runCli = (args: readonly string[]) => {
    let stdout = '';
    let stderr = '';
    const code = opsWiringMain(['--repo', dir, '--baseline', 'ops/ci/ops-wiring.baseline.json', ...args], (s) => { stdout += s; }, (s) => { stderr += s; });
    return { code, stdout, stderr };
  };

  // Unwired new-job fails AND stale deleted-job fails.
  const red = runCli([]);
  assert.equal(red.code, 1);
  assert.match(red.stderr, /ops\/new-job\/ \[ops-dir\] is unreferenced/);
  assert.match(red.stderr, /ops\/deleted-job\/ \[ops-dir\] is wired or gone/);

  // --rebaseline MUST refuse to grandfather the new unwired dir.
  const grow = runCli(['--rebaseline']);
  assert.equal(grow.code, 1);
  assert.match(grow.stderr, /refusing to grandfather NEW ops\/new-job\//);
  assert.equal(readFileSync(baselineFile, 'utf8'), `${initialBaseline}\n`);

  // Wire ops/new-job/ via package.json; now stale entry alone still fails until --rebaseline shrinks it.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { job: 'node ops/new-job/run.ts' } }));
  git('add', 'package.json');
  assert.equal(runCli([]).code, 1);

  const shrunk = runCli(['--rebaseline']);
  assert.equal(shrunk.code, 0, shrunk.stderr);
  assert.match(shrunk.stdout, /baseline now 0 entries \(was 1\)/);
  assert.deepEqual(parseOpsWiringBaseline(readFileSync(baselineFile, 'utf8')), EMPTY);

  const green = runCli([]);
  assert.equal(green.code, 0, green.stderr);
  assert.match(green.stdout, /PASS\s+ops-wiring: ok \(0 grandfathered, 0 new\)/);
});
