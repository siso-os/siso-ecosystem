import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTmp, put, runTs } from '../test-support/support.ts';

test('public provenance CLI warns by default and fails closed on request', (t) => {
  const cwd = makeTmp(t, 'provenance');
  put(cwd, {
    'map.json': { LICENSE: 'public-clean', 'src/derived.ts': 'client-derived' },
    LICENSE: 'MIT',
    'src/new.ts': 'export {};',
    'src/derived.ts': 'export {};',
  });
  const run = (...args: string[]) => runTs('bin/siso-provenance.ts', ['--map', 'map.json', ...args], { cwd });

  const help = runTs('bin/siso-provenance.ts', ['--help'], { cwd });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^usage: siso-provenance\.ts --map FILE/m);

  const noFiles = runTs('bin/siso-provenance.ts', ['--map', 'map.json'], { cwd });
  assert.equal(noFiles.status, 2);
  assert.match(noFiles.stderr, /^usage: siso-provenance\.ts --map FILE/m);

  const noMap = runTs('bin/siso-provenance.ts', ['LICENSE'], { cwd });
  assert.equal(noMap.status, 2);
  assert.match(noMap.stderr, /^usage: siso-provenance\.ts --map FILE/m);

  const warning = run('src/new.ts');
  assert.equal(warning.status, 0, warning.stderr);
  assert.match(warning.stderr, /no provenance tag/);

  const red = run('--strict-unclassified', 'LICENSE', 'src/new.ts');
  assert.equal(red.status, 1);
  assert.match(red.stderr, /^\[UNCLASSIFIED_FILE\] src\/new\.ts:1 has no provenance tag\./m);
  assert.doesNotMatch(red.stderr, /src\/new\.ts:1 src\/new\.ts:1/);

  const derived = run('--strict-unclassified', 'src/derived.ts');
  assert.equal(derived.status, 1);
  assert.match(derived.stderr, /^\[CLIENT_DERIVED_IN_PUBLIC\] src\/derived\.ts:1 client-derived file/m);

  assert.equal(run('--strict-unclassified', './LICENSE').status, 0);

  put(cwd, { 'map.json': { LICENSE: 'unknown' } });
  const badClass = run('--strict-unclassified', 'LICENSE');
  assert.equal(badClass.status, 2);
  assert.match(badClass.stderr, /^siso-provenance:.*invalid provenance class for LICENSE/m);

  put(cwd, { 'map.json': '[]' });
  const nonObject = run('--strict-unclassified', 'LICENSE');
  assert.equal(nonObject.status, 2);
  assert.match(nonObject.stderr, /^siso-provenance:.*expected a JSON object/m);

  put(cwd, { 'map.json': '{not-json' });
  const badJson = run('--strict-unclassified', 'LICENSE');
  assert.equal(badJson.status, 2);
  assert.match(badJson.stderr, /^siso-provenance:.*expected a JSON object/m);
});
