// Unit tests for default Bedrock CI adapter (packages/ci/native.ts): graph, affected closure, new consumer, fallbacks, shadow, and commands.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { CiAdapter, CiSelection } from './engine.api.ts';
import { command, createPlanner } from './native.ts';

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
}

function initGit(repo: string): void {
  const git = (args: readonly string[]) => execFileSync('git', ['-C', repo, ...args], {
    stdio: 'ignore', env: { PATH: process.env['PATH'], TZ: 'UTC' },
  });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'ci-test@example.invalid']);
  git(['config', 'user.name', 'ci-test']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
}

test('graph exports transitive dependencies, changes select affected closure, and a new consumer is discovered', (t) => {
  const adapter: CiAdapter = { createPlanner, command };
  const root = mkdtempSync(join(tmpdir(), 'ci-native-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeTree(root, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test "packages/**/*.test.ts"' } }),
    'packages/core/math.ts': 'export const add = (a: number, b: number): number => a + b;\n',
    'packages/core/mid.ts': 'import { add } from "./math.ts";\nexport const inc = (n: number): number => add(n, 1);\n',
    'packages/core/math.test.ts':
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { inc } from "./mid.ts";\n'
      + 'test("inc", () => { assert.equal(inc(1), 2); });\n',
    'packages/other/util.ts': 'export const id = (x: string): string => x;\n',
    'packages/other/util.test.ts':
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { id } from "./util.ts";\n'
      + 'test("id", () => { assert.equal(id("ok"), "ok"); });\n',
  });

  const before = adapter.createPlanner(root);
  const g1 = before.graph();
  assert.deepEqual(g1.tests, ['packages/core/math.test.ts', 'packages/other/util.test.ts']);
  assert.ok(g1.files.includes('packages/core/math.ts'));
  assert.deepEqual(g1.edges, [
    ['packages/core/math.test.ts', 'packages/core/math.ts'],
    ['packages/core/math.test.ts', 'packages/core/mid.ts'],
    ['packages/other/util.test.ts', 'packages/other/util.ts'],
  ]);

  const sel1 = before.plan(['packages/core/math.ts'], 'seed-a');
  assert.equal(sel1.mode, 'affected');
  assert.deepEqual(sel1.tests, ['packages/core/math.test.ts']);
  assert.ok(sel1.reasons.includes('affected-closure'));

  const empty = before.plan([], 'seed-a');
  assert.equal(empty.mode, 'affected');
  assert.deepEqual(empty.tests, []);
  assert.deepEqual(empty.shadow, []);

  // Add a brand-new consumer importing packages/core/math.ts and verify both direct and transitive planning.
  writeTree(root, {
    'packages/extra/new-consumer.test.ts':
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../core/math.ts";\n'
      + 'test("add", () => { assert.equal(add(2, 3), 5); });\n',
  });

  const after = adapter.createPlanner(root);
  const g2 = after.graph();
  assert.ok(g2.tests.includes('packages/extra/new-consumer.test.ts'));
  assert.ok(g2.edges.some(([consumer, input]) => consumer === 'packages/extra/new-consumer.test.ts' && input === 'packages/core/math.ts'));

  const selNewFile = after.plan(['packages/extra/new-consumer.test.ts'], 'seed-a');
  assert.equal(selNewFile.mode, 'affected');
  assert.deepEqual(selNewFile.tests, ['packages/extra/new-consumer.test.ts']);

  const selSharedDep = after.plan(['packages/core/math.ts'], 'seed-a');
  assert.equal(selSharedDep.mode, 'affected');
  assert.deepEqual(selSharedDep.tests, ['packages/core/math.test.ts', 'packages/extra/new-consumer.test.ts']);
});

test('unknown, ambiguous, deleted, and resolving manifest edits fall back conservatively to full', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-native-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeTree(root, {
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', type: 'module', scripts: { test: 'node --test "packages/**/*.test.ts"' } }),
    'packages/a/a.ts': 'export const a = 1;\n',
    'packages/a/a.test.ts': 'import { a } from "./a.ts";\nexport const v = a;\n',
    'packages/b/b.ts': 'export const b = 2;\n',
    'packages/b/b.test.ts': 'import { b } from "./b.ts";\nexport const v = b;\n',
    'config/mystery.yml': 'key: value\n',
  });
  initGit(root);

  const allTests = ['packages/a/a.test.ts', 'packages/b/b.test.ts'];
  const planner = createPlanner(root);

  const unk = planner.plan(['config/mystery.yml'], 'seed-u');
  assert.equal(unk.mode, 'full');
  assert.deepEqual(unk.tests, allTests);
  assert.deepEqual(unk.shadow, []);
  assert.ok(unk.reasons.includes('unknown:config/mystery.yml'));

  const amb = planner.plan(['../outside.ts'], 'seed-u');
  assert.equal(amb.mode, 'full');
  assert.deepEqual(amb.tests, allTests);
  assert.ok(amb.reasons.includes('ambiguous:../outside.ts'));

  const del = planner.plan(['packages/a/removed.ts'], 'seed-u');
  assert.equal(del.mode, 'full');
  assert.deepEqual(del.tests, allTests);
  assert.ok(del.reasons.includes('deleted:packages/a/removed.ts'));

  const lock = planner.plan(['package-lock.json'], 'seed-u');
  assert.equal(lock.mode, 'full');
  assert.ok(lock.reasons.includes('manifest:package-lock.json'));

  const pkgNoBase = planner.plan(['package.json'], 'seed-u');
  assert.equal(pkgNoBase.mode, 'full');
  assert.ok(pkgNoBase.reasons.includes('manifest:package.json'));

  // Non-resolving package.json edit (version bump only) with base stays selective.
  writeTree(root, {
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.1', type: 'module', scripts: { test: 'node --test "packages/**/*.test.ts"' } }),
  });
  const versionOnly = createPlanner(root).plan(['package.json'], 'seed-u', 'HEAD');
  assert.equal(versionOnly.mode, 'affected');
  assert.deepEqual(versionOnly.tests, []);

  // Resolving package.json edit (dependencies changed) with base falls back to full.
  writeTree(root, {
    'package.json': JSON.stringify({
      name: 'demo', version: '1.0.1', type: 'module', dependencies: { x: '1.0.0' },
      scripts: { test: 'node --test "packages/**/*.test.ts"' },
    }),
  });
  const depChange = createPlanner(root).plan(['package.json'], 'seed-u', 'HEAD');
  assert.equal(depChange.mode, 'full');
  assert.deepEqual(depChange.tests, allTests);
  assert.ok(depChange.reasons.includes('manifest:package.json'));
});

test('I/O, volatile, and unresolved-import tests are conservatively included while pure unrelated tests stay excluded', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-native-volatile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeTree(root, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test "packages/**/*.test.ts"' } }),
    'packages/pure/a.ts': 'export const a = 1;\n',
    'packages/pure/a.test.ts': 'import { a } from "./a.ts";\nexport const x = a;\n',
    'packages/pure/b.ts': 'export const b = 2;\n',
    'packages/pure/b.test.ts': 'import { b } from "./b.ts";\nexport const y = b;\n',
    'packages/io/fs.test.ts': 'import { existsSync } from "node:fs";\nexport const ok = existsSync(".");\n',
    'packages/vol/net.test.ts': 'import { createServer } from "node:http";\nexport const s = createServer;\n',
    'packages/vol/env.test.ts': 'export const readEnv = (k: string) => process.env[k];\n',
    'packages/bad/unresolved.test.ts': 'import { missing } from "./missing.ts";\nexport const m = missing;\n',
  });

  const sel = createPlanner(root).plan(['packages/pure/a.ts'], 'seed-v');
  assert.equal(sel.mode, 'affected');
  assert.deepEqual(sel.tests, [
    'packages/bad/unresolved.test.ts',
    'packages/io/fs.test.ts',
    'packages/pure/a.test.ts',
    'packages/vol/env.test.ts',
    'packages/vol/net.test.ts',
  ]);
  assert.equal(sel.tests.includes('packages/pure/b.test.ts'), false);
  assert.ok(sel.reasons.includes('io-conservative'));
  assert.ok(sel.reasons.includes('volatile-conservative'));
  assert.ok(sel.reasons.includes('unresolved-import'));
});

test('shadow sampling is deterministic at 500 bps over unselected tests only', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-native-shadow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const tree: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test "packages/**/*.test.ts"' } }),
    'packages/target/t.ts': 'export const t = 1;\n',
    'packages/target/t.test.ts': 'import { t } from "./t.ts";\nexport const x = t;\n',
  };
  for (let i = 0; i < 200; i++) {
    const id = String(i).padStart(3, '0');
    tree[`packages/u/u${id}.test.ts`] = `export const u = ${i};\n`;
  }
  writeTree(root, tree);

  const planner = createPlanner(root);
  const run1 = planner.plan(['packages/target/t.ts'], 'fixed-seed-1');
  const run2 = planner.plan(['packages/target/t.ts'], 'fixed-seed-1');
  const run3 = planner.plan(['packages/target/t.ts'], 'fixed-seed-2');
  assert.equal(run1.mode, 'affected');
  assert.deepEqual(run1.tests, ['packages/target/t.test.ts']);
  assert.deepEqual(run1.shadow, run2.shadow);
  assert.notDeepEqual(run1.shadow, run3.shadow);
  assert.equal(run1.shadow.includes('packages/target/t.test.ts'), false);

  let hits = 0;
  for (let s = 0; s < 10; s++) {
    hits += planner.plan(['packages/target/t.ts'], `rate-seed-${s}`).shadow.length;
  }
  // 10 seeds * 200 unselected = 2000 trials at 500 bps (5%) => expected 100.
  assert.ok(hits >= 60 && hits <= 140, `expected ~100 shadow hits across 2000 trials, got ${hits}`);
});

test('command enforces concurrency 2, PR --push, strict non-empty selection, and propagates real pass and failure', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-native-cmd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeTree(root, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test "packages/**/*.test.ts"' } }),
    'packages/a/ok.test.ts': 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("ok", () => { assert.equal(1 + 1, 2); });\n',
    'packages/b/fail.test.ts': 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("fail", () => { assert.equal(1, 2); });\n',
  });

  const sel: CiSelection = {
    mode: 'affected', tests: ['packages/a/ok.test.ts'], shadow: ['packages/b/fail.test.ts'], reasons: ['affected-closure'],
  };

  const focusCmd = command({ root, base: 'HEAD', head: 'HEAD', mode: 'focus', selection: sel });
  assert.match(focusCmd.args[0] ?? '', /bin\/siso-test\.ts$/);
  assert.ok(focusCmd.args.includes('--mode=cached'));
  assert.ok(focusCmd.args.includes('--concurrency=2'));
  assert.equal(focusCmd.env?.['TZ'], 'UTC');
  assert.equal(focusCmd.env?.['SISO_TEST_MAX_CONCURRENCY'], '2');
  assert.equal(focusCmd.args.includes('packages/a/ok.test.ts'), true);
  assert.equal(focusCmd.args.includes('packages/b/fail.test.ts'), false);

  const auditCmd = command({ root, base: 'HEAD', head: 'HEAD', mode: 'audit', selection: sel });
  assert.equal(auditCmd.args.includes('packages/a/ok.test.ts'), true);
  assert.equal(auditCmd.args.includes('packages/b/fail.test.ts'), true);

  const prCmd = command({ root, base: 'HEAD', head: 'HEAD', mode: 'pr', selection: sel });
  assert.match(prCmd.args[0] ?? '', /bin\/siso-check\.ts$/);
  assert.ok(prCmd.args.includes('--push'));
  assert.equal(prCmd.args.includes('--ci'), false);
  assert.equal(prCmd.env?.['TZ'], 'UTC');

  // Strict no passing empty selection.
  const emptySel: CiSelection = { mode: 'affected', tests: [], shadow: ['packages/a/ok.test.ts'], reasons: [] };
  assert.throws(() => command({ root, base: 'HEAD', head: 'HEAD', mode: 'focus', selection: emptySel }), /empty test selection/);
  assert.throws(
    () => command({ root, base: 'HEAD', head: 'HEAD', mode: 'audit', selection: { mode: 'affected', tests: [], shadow: [], reasons: [] } }),
    /empty test selection/,
  );
  assert.throws(
    () => command({ root, base: 'HEAD', head: 'HEAD', mode: 'focus', selection: { mode: 'affected', tests: ['../bad.test.ts'], shadow: [], reasons: [] } }),
    /unsafe test path/,
  );

  // Real execution through bin/siso-test.ts: focus passes (and writes test-cache), failing test exits non-zero.
  const cleanEnv = { ...process.env, ...focusCmd.env };
  delete cleanEnv['NODE_TEST_CONTEXT'];
  const passRun = spawnSync(process.execPath, [...focusCmd.args], { cwd: root, env: cleanEnv, encoding: 'utf8', timeout: 30_000 });
  assert.equal(passRun.status, 0, passRun.stderr || passRun.stdout);
  assert.ok(existsSync(join(root, '.out', 'test-cache', 'entries')));

  const failCmd = command({
    root, base: 'HEAD', head: 'HEAD', mode: 'focus',
    selection: { mode: 'affected', tests: ['packages/b/fail.test.ts'], shadow: [], reasons: ['affected-closure'] },
  });
  const failRun = spawnSync(process.execPath, [...failCmd.args], { cwd: root, env: cleanEnv, encoding: 'utf8', timeout: 30_000 });
  assert.equal(failRun.status, 1);
});
