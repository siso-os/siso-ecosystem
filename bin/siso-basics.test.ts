// Tests for bin/siso-basics.ts: planted bad and good cases per check in temporary git repos.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { checkWorkflowPhysics } from '../packages/gates/v2/ci-physics.ts';
import { checkWorkflow } from '../packages/teeth/workflow-and-lint-lock.ts';
import { formatReport, runBasics } from './siso-basics.ts';

const ROOT = join(import.meta.dirname, '..');
const SHA_CO = '11bd71901bbe5b1630ceea73d27597364c9af683';
const FAKE_GH = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
const FAKE_HASH = 'a3f1c9e0b4d278651234567890abcdef1234567890abcdef1234567890abcdef';

function git(dir: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function write(dir: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
}

function makeRepo(t: TestContext, baseFiles: Record<string, string | Buffer>): { dir: string; base: string } {
  const dir = mkdtempSync(join(tmpdir(), 'siso-basics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['config', 'user.email', 'test@localhost.invalid']);
  write(dir, { 'README.md': '# demo\n', ...baseFiles });
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  return { dir, base };
}

function commit(dir: string, files: Record<string, string | Buffer>, msg = 'pr'): void {
  write(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', msg]);
}

const GOOD_WF = `name: ci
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
      - uses: actions/checkout@${SHA_CO} # v4.2.2
        with:
          persist-credentials: false
      - run: python3 -m pytest
`;

test('basics.yml itself passes workflow physics and has zero pinning/permission/trigger issues', () => {
  const wf = readFileSync(join(ROOT, '.github', 'workflows', 'basics.yml'), 'utf8');
  assert.deepEqual(checkWorkflowPhysics('.github/workflows/basics.yml', wf), []);
  const verifyOnly = new Set(['workflow/missing-test', 'workflow/missing-verify', 'workflow/missing-typecheck', 'workflow/prove-live']);
  const wfIssues = checkWorkflow('.github/workflows/basics.yml', wf, null).filter((f) => !verifyOnly.has(f.rule));
  assert.deepEqual(wfIssues, []);
});

test('secrets: catches new secret (redacted), allows jsonl hex hash, ignores old commit secret', (t) => {
  const { dir, base } = makeRepo(t, { 'old.txt': `token=${FAKE_GH}\n` });
  // Good PR: .jsonl hex hash passes and old secret does not block.
  commit(dir, { 'events.jsonl': `{"hash":"${FAKE_HASH}","token":"${FAKE_HASH}"}\n` });
  const good = runBasics({ repo: dir, base });
  assert.equal(good.exit, 0, formatReport(good));

  // Bad PR: new secret in code fails and never prints the raw secret.
  commit(dir, { 'app.py': `TOKEN = "${FAKE_GH}"\n` });
  const bad = runBasics({ repo: dir, base });
  assert.equal(bad.exit, 1, formatReport(bad));
  assert.ok(bad.findings.some((f) => f.check === 'secrets'), formatReport(bad));
  assert.ok(!formatReport(bad).includes(FAKE_GH), 'secret value must be redacted');
});

test('secrets: real token prefix inside .jsonl is still caught', (t) => {
  const { dir, base } = makeRepo(t, {});
  commit(dir, { 'events.jsonl': `{"key":"${FAKE_GH}"}\n` });
  const r = runBasics({ repo: dir, base });
  assert.equal(r.exit, 1, formatReport(r));
  assert.ok(r.findings.some((f) => f.check === 'secrets'));
});

test('secrets: missing gitleaks exits 2 (never looks like a pass)', (t) => {
  const { dir, base } = makeRepo(t, {});
  commit(dir, { 'a.txt': 'ok\n' });
  const r = runBasics({ repo: dir, base, gitleaksBin: 'definitely-no-such-gitleaks-bin' });
  assert.equal(r.exit, 2, formatReport(r));
  assert.ok(r.errors.length > 0);
});

test('tests: new unrun Python test fails; old unrun warns; waivers, runners, and cannot-tell pass', (t) => {
  const { dir, base } = makeRepo(t, { 'old_test.py': 'def test_old(): pass\n' });
  commit(dir, { 'notes.md': 'touch\n' });
  const warnOnly = runBasics({ repo: dir, base });
  assert.equal(warnOnly.exit, 0, formatReport(warnOnly));
  assert.ok(warnOnly.findings.some((f) => f.rule === 'tests/existing-orphan' && f.severity === 'warning'));

  // Planted bad: new unrun Python test fails.
  commit(dir, { 'pkg/test_new.py': 'def test_new(): pass\n' });
  const bad = runBasics({ repo: dir, base });
  assert.equal(bad.exit, 1, formatReport(bad));
  assert.ok(bad.findings.some((f) => f.rule === 'tests/new-orphan' && f.file === 'pkg/test_new.py'));

  // Waiving in manual-tools.json passes.
  commit(dir, {
    'manual-tools.json': JSON.stringify([{ path: 'pkg/test_new.py', owner: 'qa', reason: 'needs device' }]),
  });
  const waived = runBasics({ repo: dir, base });
  assert.equal(waived.exit, 0, formatReport(waived));
});

test('tests: recognizes pytest, unittest discover, go test, swift test, make, shell, and cannot-tell', (t) => {
  const { dir, base } = makeRepo(t, {
    '.github/workflows/ci.yml': [
      'name: ci',
      'on:',
      '  pull_request:',
      'permissions:',
      '  contents: read',
      'env:',
      '  TZ: UTC',
      'jobs:',
      '  all:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps:',
      `      - uses: actions/checkout@${SHA_CO}`,
      '        with:',
      '          persist-credentials: false',
      '      - run: make check',
      '      - run: go test ./...',
      '      - run: swift test',
      '      - run: bash scripts/smoke.test.sh',
      '      - run: python3 -m unittest discover -s unit',
      '      - run: node --test "js/*.test.js"',
    ].join('\n'),
    Makefile: 'check:\n\tpython3 -m pytest py/\n',
  });
  commit(dir, {
    'py/test_a.py': 'def test_a(): pass\n',
    'unit/test_b.py': 'import unittest\n',
    'cmd/app_test.go': 'package cmd\n',
    'Tests/AppTests.swift': 'import XCTest\n',
    'scripts/smoke.test.sh': '#!/bin/sh\necho ok\n',
    'js/a.test.js': 'import { test } from "node:test";\ntest("a", () => {});\n',
  });
  const good = runBasics({ repo: dir, base });
  assert.equal(good.exit, 0, formatReport(good));
  assert.equal(good.findings.filter((f) => f.severity === 'error').length, 0);

  // Dynamic runner -> cannot-tell, not failure.
  const dyn = makeRepo(t, {
    '.github/workflows/ci.yml': GOOD_WF.replace('python3 -m pytest', 'bash run_tests.sh'),
    'run_tests.sh': '#!/bin/sh\npytest $SELECTED_TESTS\n',
  });
  commit(dyn.dir, { 'test_dyn.py': 'def test_d(): pass\n' });
  const ct = runBasics({ repo: dyn.dir, base: dyn.base });
  assert.equal(ct.exit, 0, formatReport(ct));
  assert.ok(ct.findings.some((f) => f.rule === 'tests/cannot-tell'));

  // A runner with a JSON list: the list settles it, unless the runner also walks folders (the list is then its exceptions).
  for (const [body, exit] of [['json.load(open("list.json"))', 1], ['json.load(open("list.json")); Path("t").glob("test_*.py")', 0]] as const) {
    const inv = makeRepo(t, {
      '.github/workflows/ci.yml': GOOD_WF.replace('python3 -m pytest', 'python3 run_all.py'),
      'run_all.py': `${body}\n`, 'list.json': '["t/test_known.py"]', 't/test_known.py': 'def test_k(): pass\n',
    });
    commit(inv.dir, { 't/test_new.py': 'def test_n(): pass\n' });
    const r = runBasics({ repo: inv.dir, base: inv.base });
    assert.equal(r.exit, exit, formatReport(r));
  }
});

test('workflows: catches bad workflow rules, allows clean non-TS workflow, exits 2 on unreadable', (t) => {
  const { dir, base } = makeRepo(t, {});
  commit(dir, { '.github/workflows/good.yml': GOOD_WF });
  const good = runBasics({ repo: dir, base });
  assert.equal(good.exit, 0, formatReport(good));
  assert.ok(!good.findings.some((f) => f.rule === 'ci-physics/missing-compile-cache'));

  // A slow job is named, not blocked.
  const slow = makeRepo(t, {});
  commit(slow.dir, { '.github/workflows/slow.yml': GOOD_WF.replace(/timeout-minutes: \d+/, 'timeout-minutes: 45') });
  const s = runBasics({ repo: slow.dir, base: slow.base });
  assert.equal(s.exit, 0, formatReport(s));
  assert.ok(s.findings.some((f) => f.rule === 'ci-physics/pr-slow-tier' && f.severity === 'warning'));

  const badWf = `name: bad
on:
  pull_request_target:
permissions: write-all
jobs:
  run:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
`;
  const r2 = makeRepo(t, {});
  commit(r2.dir, { '.github/workflows/bad.yml': badWf });
  const bad = runBasics({ repo: r2.dir, base: r2.base });
  assert.equal(bad.exit, 1, formatReport(bad));
  const rules = new Set(bad.findings.map((f) => f.rule));
  assert.ok(rules.has('workflows/pull-request-target'), [...rules].join(','));
  assert.ok(rules.has('workflows/pr-write-permission'), [...rules].join(','));
  assert.ok(rules.has('ci-physics/floating-action-ref') || rules.has('workflows/unpinned-action'), [...rules].join(','));
  assert.ok(rules.has('ci-physics/pr-slow-tier') || rules.has('workflows/missing-timeout'), [...rules].join(','));

  // Unreadable workflow -> exit 2.
  const r3 = makeRepo(t, {});
  commit(r3.dir, { '.github/workflows/broken.yml': 'on:\n\tbad: true\n' });
  const broken = runBasics({ repo: r3.dir, base: r3.base });
  assert.equal(broken.exit, 2, formatReport(broken));
  assert.ok(broken.errors.some((e) => e.includes('unreadable workflow')));
});

test('hygiene: conflict markers and blob cap catch bad and ignore markdown headings and unchanged big files', (t) => {
  const big = 'x'.repeat(3000);
  const { dir, base } = makeRepo(t, { 'old.bin': big });
  commit(dir, {
    'doc.md': 'Heading\n=======\n\nBody.\n',
    'small.txt': 'ok\n',
    'web/package-lock.json': big,
  });
  const good = runBasics({ repo: dir, base, blobCap: 1000 });
  assert.equal(good.exit, 0, formatReport(good));

  commit(dir, {
    'conflict.txt': '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch\n',
    'new.bin': big,
  });
  const bad = runBasics({ repo: dir, base, blobCap: 1000 });
  assert.equal(bad.exit, 1, formatReport(bad));
  assert.ok(bad.findings.some((f) => f.rule === 'hygiene/conflict-marker' && f.file === 'conflict.txt'));
  assert.ok(bad.findings.some((f) => f.rule === 'hygiene/blob-size' && f.file === 'new.bin'));

  // A file already over the cap may grow a little; it may not gain a cap's worth in one pull request.
  const { dir: d2, base: b2 } = makeRepo(t, { 'map.tsv': big });
  commit(d2, { 'map.tsv': `${big}one more row\n` });
  assert.equal(runBasics({ repo: d2, base: b2, blobCap: 1000 }).exit, 0);
  commit(d2, { 'map.tsv': big + big });
  assert.equal(runBasics({ repo: d2, base: b2, blobCap: 1000 }).exit, 1);
});

test('mode=report exits 0 on findings but still exits 2 on bad --base', (t) => {
  const { dir, base } = makeRepo(t, {});
  commit(dir, { 'new.bin': 'x'.repeat(200) });
  const rep = runBasics({ repo: dir, base, blobCap: 50, mode: 'report' });
  assert.equal(rep.exit, 0, formatReport(rep));
  assert.ok(rep.findings.some((f) => f.rule === 'hygiene/blob-size'));

  const missingBase = runBasics({ repo: dir, base: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', mode: 'report' });
  assert.equal(missingBase.exit, 2, formatReport(missingBase));
});
