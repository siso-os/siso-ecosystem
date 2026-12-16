import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { runLocalTry, runShip } from './local-dev.ts';

test('a failed freshness check stops shipping before any receipt check or rewrite', async (t) => {
  const root = makeTmp(t, 'ship-order');
  const previous = process.env['SISO_OSS_DENY_FILE'];
  t.after(() => {
    if (previous === undefined) delete process.env['SISO_OSS_DENY_FILE'];
    else process.env['SISO_OSS_DENY_FILE'] = previous;
  });
  process.env['SISO_OSS_DENY_FILE'] = join(root, 'deny.txt');
  const record = (step: string) =>
    `import { appendFileSync } from 'node:fs'; appendFileSync('steps', '${step}'); process.exitCode = 1;`;
  put(root, {
    'package.json': { type: 'module' },
    'deny.txt': 'fixture-only',
    'bin/siso-flywheel-fresh.ts': record('freshness'),
    'packages/truth/bin/siso-prove.ts': record('prover'),
  });

  assert.equal(await runShip(root), 1);
  assert.equal(readFileSync(join(root, 'steps'), 'utf8'), 'freshness');
});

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

test('runShip runs prove, check --push, and oss-check with --repo and fails when a wall fails', async (t) => {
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
    'docs/receipts/a.json': '{}',
    'bin/siso-flywheel-fresh.ts': 'process.exitCode = 0;',
    'packages/truth/bin/siso-prove.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('prove.args', process.argv.slice(2).join(' '));",
    'bin/siso-check.ts': 'process.exitCode = 0;',
    'bin/siso-oss-check.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('oss.args', process.argv.slice(2).join(' ')); process.exitCode = 0;",
  });
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['add', '.'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: root });
  assert.equal(await runShip(root), 0);
  assert.equal(readFileSync(join(root, 'prove.args'), 'utf8'), '--check');
  assert.match(readFileSync(join(root, 'oss.args'), 'utf8'), /^--repo \. --accept /);
  put(root, { 'bin/siso-check.ts': 'process.exitCode = 1;' });
  assert.equal(await runShip(root), 1);
});
