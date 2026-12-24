import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { runFastTests, runLocalTry, runShip } from './local-dev.ts';

test('runLocalTry forwards target and extra args to siso-grade and reports usage when missing', (t) => {
  const root = makeTmp(t, 'try-route');
  const target = makeTmp(t, 'try-target');
  put(root, {
    'package.json': { type: 'module' },
    'packages/code-grader/bin/siso-grade.ts':
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[3] + '/seen.json', JSON.stringify(process.argv.slice(2)));",
  });
  const savedCi = process.env['CI'], savedGh = process.env['GITHUB_ACTIONS'];
  delete process.env['CI']; delete process.env['GITHUB_ACTIONS'];
  t.after(() => {
    if (savedCi !== undefined) process.env['CI'] = savedCi;
    if (savedGh !== undefined) process.env['GITHUB_ACTIONS'] = savedGh;
  });
  assert.equal(runLocalTry(root, []), 2);
  assert.equal(runLocalTry(root, [target, '--json']), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(target, 'seen.json'), 'utf8')), ['--repo', target, '--json']);
});

test('test-fast runs the tests it finds and leaves the slow ones out', (t) => {
  const root = makeTmp(t, 'test-fast'), context = process.env['NODE_TEST_CONTEXT'];
  const saysItRan = "import { writeFileSync } from 'node:fs'; import { basename } from 'node:path'; writeFileSync(`ran/${basename(import.meta.url)}`, '');";
  const slow = ['test/survivors-and-locks.test.ts', 'packages/formal/ledger-quint.test.ts', 'packages/deploy/deploy.test.ts', 'packages/db/pool.test.ts',
    'bin/siso-agent-exec.test.ts', 'test/hooks-45.test.ts'];
  put(root, Object.fromEntries([['package.json', { type: 'module' }], ['ran/.keep', ''], ...[...slow, 'test/quick.test.ts'].map((f) => [f, saysItRan])]));
  delete process.env['NODE_TEST_CONTEXT']; // with it a nested `node --test` runs nothing
  t.after(() => { if (context !== undefined) process.env['NODE_TEST_CONTEXT'] = context; });
  assert.equal(runFastTests(root, []), 0);
  assert.deepEqual(readdirSync(join(root, 'ran')).filter((f) => f !== '.keep'), ['quick.test.ts']);
});

test('runShip runs check --push and oss-check with the private list, fails when either fails, and commits nothing', async (t) => {
  const root = makeTmp(t, 'ship-walls');
  const previous = process.env['SISO_OSS_DENY_FILE'];
  t.after(() => {
    if (previous === undefined) delete process.env['SISO_OSS_DENY_FILE'];
    else process.env['SISO_OSS_DENY_FILE'] = previous;
  });
  process.env['SISO_OSS_DENY_FILE'] = join(root, 'deny.txt');
  put(root, {
    'package.json': { type: 'module' },
    'deny.txt': 'fixture-only',
    'bin/siso-flywheel-fresh.ts': 'process.exitCode = 1;', // the merge queue certifies releases: ship never asks
    'packages/truth/bin/siso-prove.ts': 'process.exitCode = 1;', // the pull request proves every feature live: nor this
    'bin/siso-check.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('check.args', process.argv.slice(2).join(' '));",
    'bin/siso-oss-check.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('oss.args', process.argv.slice(2).join(' ')); process.exitCode = 0;",
  });
  const git = (...args: string[]): string => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' }).stdout;
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
  assert.equal(await runShip(root), 0);
  assert.equal(readFileSync(join(root, 'check.args'), 'utf8'), '--push');
  assert.match(readFileSync(join(root, 'oss.args'), 'utf8'), /^--repo \. --accept .* --require-deny --deny-file .*deny\.txt$/);
  assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1');
  put(root, { 'bin/siso-check.ts': 'process.exitCode = 1;' });
  assert.equal(await runShip(root), 1);
  put(root, { 'bin/siso-check.ts': 'process.exitCode = 0;', 'bin/siso-oss-check.ts': 'process.exitCode = 1;' });
  assert.equal(await runShip(root), 1);
});
