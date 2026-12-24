// siso-unused as it is called: knip's own words when it asks, its own when it does not have to, and nothing done on a wrong call.
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put, runTs } from '../test-support/support.ts';

const HERE = 'bin/siso-unused.ts';

test('a call without rules or without a command is refused; SISO_UNUSED=knip and a folder without git are knip\'s', (t) => {
  const cwd = makeTmp(t), home = join(cwd, 'home'), knip = join(cwd, 'knip');
  put(cwd, { knip: '#!/bin/sh\necho "knip $*"\necho told >&2\nexit 1\n', 'knip.json': '{}' });
  chmodSync(knip, 0o755);
  const env = { HOME: home, SISO_LIVE: '0', GIT_CEILING_DIRECTORIES: cwd };
  for (const args of [[], ['--config', 'knip.json'], ['--config', 'knip.json', '--'], ['--other', 'x', '--', knip], ['--config', '--', knip], ['--', knip]]) {
    const r = runTs(HERE, args, { cwd, env });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^usage: siso-unused/);
  }
  const stale = runTs(HERE, ['--config', 'knip.json', '--', knip, '--cache'], { cwd, env });
  assert.deepEqual([stale.status, stale.stdout], [2, '']);
  assert.match(stale.stderr, /without --cache/);
  const call = ['--config', 'knip.json', '--', knip, '--reporter', 'json'];
  const off = runTs(HERE, call, { cwd, env: { ...env, SISO_UNUSED: 'knip' } });
  assert.deepEqual([off.status, off.stdout, off.stderr], [1, 'knip --reporter json\n', 'told\n']);
  const bare = runTs(HERE, call, { cwd, env });
  assert.deepEqual([bare.status, bare.stdout], [1, 'knip --reporter json\n']);
  assert.match(bare.stderr, /^siso-unused: knip is asked: .*\ntold\n$/);
  assert.equal(runTs(HERE, ['--config', 'knip.json', '--', join(cwd, 'not-there')], { cwd, env }).status, 2);
});
