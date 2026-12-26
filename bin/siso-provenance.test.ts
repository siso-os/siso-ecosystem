import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTmp, put, runTs } from '../test-support/support.ts';

test('public provenance CLI warns by default and fails closed on request', (t) => {
  const cwd = makeTmp(t, 'provenance');
  put(cwd, { 'map.json': { LICENSE: 'public-clean' }, LICENSE: 'MIT', 'src/new.ts': 'export {};' });
  const run = (...args: string[]) => runTs('bin/siso-provenance.ts', ['--map', 'map.json', ...args], { cwd });
  const warning = run('src/new.ts');
  assert.equal(warning.status, 0, warning.stderr);
  assert.match(warning.stderr, /no provenance tag/);
  const red = run('--strict-unclassified', 'LICENSE', 'src/new.ts');
  assert.equal(red.status, 1);
  assert.match(red.stderr, /UNCLASSIFIED_FILE.*src\/new\.ts:1.*Fix:/);
  assert.equal(run('--strict-unclassified', './LICENSE').status, 0);
  put(cwd, { 'map.json': { LICENSE: 'unknown' } });
  assert.equal(run('--strict-unclassified', 'LICENSE').status, 2);
});
