import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { git, makeTmp, put, runTs } from '../../test-support/harness.ts';
import { parseJson } from '../contract/contract.api.ts';
import { ciMain } from './cli.ts';
import { prBenchMain, replayPrBench, summarizeReplay, type PrBenchReport } from './pr-bench.ts';

function commit(repo: string, subject: string): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', subject);
}

function history(t: TestContext): string {
  const repo = makeTmp(t, 'pr-history');
  git(repo, 'init', '-q');
  put(repo, {
    'package.json': { type: 'module', scripts: { test: 'node --test "src/*.test.ts"' } },
    'src/a.ts': 'export const a = false;\n',
    'src/b.ts': 'export const b = false;\n',
    'src/a.test.ts': "import { a } from './a.ts';\nimport assert from 'node:assert/strict';\nassert.equal(a, true);",
    'src/b.test.ts': "import './b.ts';",
    'src/c.test.ts': "import './a.ts';",
    'unused.ts': 'export const flag = true;\n',
  });
  commit(repo, 'base');
  put(repo, { 'src/a.ts': 'export const a = true;\n' });
  commit(repo, 'two consumers');
  return repo;
}

test('first-parent replay measures both rename paths, all fallback reasons, nearest ranks and a strict threshold', async (t) => {
  const repo = history(t), temp = makeTmp(t, 'replay-tmp');
  put(repo, { 'src/b.ts': 'export const b = true;\n' });
  commit(repo, 'one consumer');
  git(repo, 'mv', 'unused.ts', 'renamed.ts');
  commit(repo, 'move');
  put(repo, { 'package-lock.json': {} });
  commit(repo, 'manifest');
  put(repo, { 'notes.md': 'notes' });
  commit(repo, 'outside');
  put(repo, { 'src/b.test.ts': "import './missing.ts';" });
  commit(repo, 'dangling');
  const before = git(repo, 'rev-parse', 'HEAD'), index = readFileSync(join(repo, '.git/index'));
  put(repo, { 'src/a.ts': 'dirty', 'local.txt': 'untouched' });
  const args = ['pr-bench', '--repo', repo, '--replay', '6', '--json', '--out', 'reports/ci/replay.json', '--fail-on-fallback-pct', '66.6'];
  const run = runTs('bin/siso-ci.ts', args, { env: { TMPDIR: temp, GIT_DIR: join(temp, 'absent') } });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(readdirSync(temp).filter((s) => s.startsWith('siso-pr-bench-')), []);
  assert.equal(readFileSync(join(repo, 'reports/ci/replay.json'), 'utf8'), run.stdout);
  assert.ok(!run.stdout.includes(repo));
  const r = parseJson(run.stdout) as PrBenchReport;
  assert.equal(r.schema, 'siso.pr-bench/1');
  assert.equal(r.commitsReplayed, 6);
  assert.equal(r.fallbackCount, 4);
  assert.equal(r.fallbackPct, 400 / 6);
  assert.deepEqual(r.fallbackReasons, { manifest: 1, deleted: 1, 'outside-graph': 1, unresolved: 1 });
  assert.deepEqual(r.sibling, { p50: 0, p95: 1, max: 1 });
  assert.deepEqual(r.closure, { p50: 3, p95: 3, max: 3 });
  assert.deepEqual(r.full, { p50: 3, max: 3 });
  assert.equal(r.reductionPct, 300 / 18);
  assert.equal(r.seedRecall, undefined);
  assert.deepEqual(r.commits.map((c) => c.closureCount), [3, 3, 3, 3, 1, 2]);
  assert.deepEqual(r.commits.map((c) => c.siblingCount), [1, 0, 0, 0, 1, 1]);
  assert.deepEqual(r.commits.map((c) => c.changedCount), [1, 1, 1, 2, 1, 1]);
  assert.deepEqual(r.commits.map((c) => c.fallbackReason), ['unresolved', 'outside-graph', 'manifest', 'deleted', null, null]);
  assert.ok(r.commits.every((c) => c.ms >= 0 && c.fallback === Boolean(c.fallbackReason) && c.fullCount === 3));
  assert.deepEqual(r.worstCommits.map((c) => c.subject), ['dangling', 'outside', 'manifest', 'move', 'two consumers']);
  assert.equal(r.commits[0]?.sha, before.trim());
  assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(readFileSync(join(repo, '.git/index')), index);
  assert.equal(readFileSync(join(repo, 'src/a.ts'), 'utf8'), 'dirty');
  assert.equal(readFileSync(join(repo, 'local.txt'), 'utf8'), 'untouched');
  let summary = '';
  assert.equal(await ciMain(['pr-bench', '--fail-on-fallback-pct', '100'], { repo, stdout: (s) => { summary += s; } }), 0);
  assert.match(summary, /7 commits, fallback 71.43%, p50 sibling\/closure\/full 1\/3\/3, reduction 14.29%/);
  assert.ok(existsSync(join(repo, '.out/pr-bench.json')));
});

test('recall compares a real one-line mutant with the green baseline and includes a non-code case', async (t) => {
  const repo = history(t);
  put(repo, { 'note.txt': 'alpha\n' });
  commit(repo, 'data');
  const r = await replayPrBench(repo, 2, 2);
  assert.deepEqual(r.seedRecall, { planted: 2, invalid: 0, caught: 1, fullKills: 1, upperBound95: 1 });
  assert.deepEqual(r.commits.map((c) => c.subject), ['data', 'two consumers']);
  assert.equal(git(repo, 'status', '--short'), '');
  assert.equal(readFileSync(join(repo, 'src/a.ts'), 'utf8'), 'export const a = true;\n');
  assert.equal(readFileSync(join(repo, 'note.txt'), 'utf8'), 'alpha\n');
  put(repo, { 'src/a.ts': 'export const a = false;\n' });
  commit(repo, 'bad baseline');
  let summary = '';
  assert.equal(await prBenchMain(['--replay', '1', '--seed-recall', '1'], repo, (s) => { summary += s; }), 0);
  assert.match(summary, /recall=0\/0 upperBound95=1 invalid=1/);
});

test('short histories, empty suites, bad options and failed clones leave no scratch or misplaced receipts', async (t) => {
  const repo = makeTmp(t, 'pr-empty'), temp = makeTmp(t, 'replay-tmp');
  const bad = runTs('bin/siso-ci.ts', ['pr-bench', '--repo', repo], { env: { TMPDIR: temp } });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /pr-bench:/);
  assert.deepEqual(readdirSync(temp).filter((s) => s.startsWith('siso-pr-bench-')), []);
  git(repo, 'init', '-q');
  put(repo, { 'test/file.txt': 'file' });
  commit(repo, 'root');
  const r = await replayPrBench(repo);
  assert.equal(r.commitsReplayed, 1);
  assert.equal(r.commits[0]?.changedCount, 1);
  assert.equal(r.full.max, 0);
  let summary = '';
  assert.equal(await prBenchMain(['--fail-on-fallback-pct', '100'], repo, (s) => { summary += s; }), 0);
  assert.match(summary, /fallback 100.00%/);
  assert.deepEqual((await replayPrBench(repo, 1, 1)).seedRecall, { planted: 0, invalid: 0, fullKills: 0, caught: 0, upperBound95: 1 });
  assert.equal(r.reductionPct, 0);
  assert.equal(summarizeReplay([]).fallbackPct, 0);
  assert.deepEqual(summarizeReplay([]).sibling, { p50: 0, p95: 0, max: 0 });
  symlinkSync(temp, join(repo, 'escape'), 'dir');
  for (const arg of [['--replay', '0'], ['--replay', '1.2'], ['--seed-recall=-1'], ['--fail-on-fallback-pct', '101'],
    ['--fail-on-fallback-pct', 'NaN'], ['--out', '../file'], ['--out', '.git/config'], ['--out', join(temp, 'x')], ['--out', 'escape/x'],
    ['--out', 'test/file.txt']]) {
    let message = '';
    assert.equal(await prBenchMain(arg, repo, assert.fail, (s) => { message += s; }), 2, arg.join(' '));
    assert.match(message, /usage: siso ci pr-bench/);
  }
  let help = '';
  assert.equal(await prBenchMain(['-h'], repo, (s) => { help += s; }), 0);
  assert.match(help, /--seed-recall/);
  assert.deepEqual(readdirSync(temp).filter((s) => s === 'x'), []);
  assert.equal(readFileSync(join(repo, 'test/file.txt'), 'utf8'), 'file');
});

test('a hidden consumer can kill a seed missed by the selected suite, and a symlink is never mutated', async (t) => {
  const repo = makeTmp(t, 'hidden-consumer');
  git(repo, 'init', '-q');
  put(repo, {
    'package.json': { type: 'commonjs', scripts: { test: 'node --test "test/*.test.cts"' } },
    'src/value.ts': 'const flag = false;\nmodule.exports = flag;\n',
    'test/direct.test.cts': "require('../src/value.ts');",
    'test/hidden.test.cts': "const load = require; require('node:assert/strict').equal(load('../src/value.ts'), true);",
  });
  commit(repo, 'before');
  put(repo, { 'src/value.ts': 'const flag = true;\nmodule.exports = flag;\n' });
  commit(repo, 'changed');
  const r = await replayPrBench(repo, 1, 1);
  assert.equal(r.closure.max, 1);
  assert.equal(r.full.max, 2);
  assert.deepEqual(r.seedRecall, { planted: 1, invalid: 0, fullKills: 1, caught: 0, upperBound95: 1 });
  symlinkSync('value.ts', join(repo, 'src/alias.ts'));
  commit(repo, 'symlink');
  assert.equal((await replayPrBench(repo, 1, 1)).seedRecall?.planted, 0);
  assert.equal(git(repo, 'status', '--short'), '');
});

test('the rule-of-three bound uses observed full-suite kills, with a hard cap on the sampled commits', async (t) => {
  const repo = history(t);
  for (const k of [1, 2, 3, 4]) {
    put(repo, { 'src/a.ts': `export const a = true; // revision ${k}\n` });
    commit(repo, 'still true');
  }
  const report = await replayPrBench(repo, 5, 4);
  assert.deepEqual(report.seedRecall, { planted: 4, invalid: 0, fullKills: 4, caught: 4, upperBound95: 0.75 });
});

test('metadata and receipt replays use declared consumers and report paths covered only by whole-tree readers', async (t) => {
  const repo = history(t);
  put(repo, {
    'src/pkg.test.ts': "import { readFileSync } from 'node:fs'; readFileSync('package.json');",
    'src/docs.test.ts': "import { readdirSync } from 'node:fs'; readdirSync('docs/receipts');",
    'src/log.test.ts': "import { readdirSync } from 'node:fs'; readdirSync('docs/flywheel');",
    'src/proof.test.ts': "import { readdirSync } from 'node:fs'; readdirSync('docs/proof');",
  });
  commit(repo, 'consumers');
  const pkg = { type: 'module', scripts: { test: 'node --test "src/*.test.ts"' }, version: '2' };
  put(repo, { 'package.json': pkg });
  commit(repo, 'version');
  put(repo, { 'docs/receipts/unit.json': {}, 'docs/proof/unit.json': {}, 'docs/flywheel/RUN-2.json': {} });
  commit(repo, 'generated');
  put(repo, { 'unlisted.dat': 'data' });
  commit(repo, 'tree');
  put(repo, { 'package.json': { ...pkg, engines: { node: '>=22' } } });
  commit(repo, 'runtime');
  const r = await replayPrBench(repo, 4);
  assert.deepEqual(r.commits.map((c) => c.closureCount), [7, 4, 3, 1]);
  assert.deepEqual(r.fallbackReasons, { manifest: 1 });
  assert.deepEqual(r.missingInventory, ['unlisted.dat']);
  let output = '';
  assert.equal(await prBenchMain(['--replay', '4'], repo, (s) => { output += s; }), 0);
  assert.match(output, /fallbackReasons={"manifest":1} missingInventory=1/);
});
