import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { saltOf } from './cache.ts';
import { makeGraph } from './graph.ts';
import { openHashes } from './state.ts';
import { assessCacheability, closureVolatility } from './volatility.ts';

test('portable salts normalize complete prefixes, preserve suffixes and distinguish unset, empty, and literal values', () => {
  const salt = (home: string, temp: string, suffix: string | undefined) => {
    const root = `${home}/project`;
    const values: NodeJS.ProcessEnv = { HOME: home, PATH: `${root}/bin:${home}/bin:${temp}/tools`, V: suffix };
    return saltOf({ root, temp, file: 'x', runner: 'v', isolation: 'none', timeoutMs: 10, manifests: 'm', env: ['HOME', 'PATH', 'V'] },
      { node: '22', arch: 'arm64', os: 'linux', envValues: (n) => values[n] });
  };
  assert.equal(salt('/a', '/tmp1', '/a/project'), salt('/b', '/tmp2', '/b/project'));
  assert.notEqual(salt('/a', '/tmp1', '/a/project/one'), salt('/b', '/tmp2', '/b/project/two'));
  assert.notEqual(salt('/a', '/tmp1', '/abc'), salt('/b', '/tmp2', '/bbc'));
  assert.equal(new Set([undefined, '', '<unset>', '/a', '/a/project', '/tmp1'].map((v) => salt('/a', '/tmp1', v))).size, 6);
});

test('only executable bits survive host permission changes', (t) => {
  const root = makeTmp(t, 'permissions'), file = join(root, 'script');
  put(root, { script: 'example' });
  const hashes = openHashes(root, join(root, 'state'));
  const mode = (bits: number) => { chmodSync(file, bits); return hashes.file(file); };
  assert.equal(mode(0o600), mode(0o644));
  assert.notEqual(mode(0o644), mode(0o744));
  assert.notEqual(mode(0o744), mode(0o755));
});

test('portable proofs exclude unkeyed effects transitively', (t) => {
  const root = makeTmp(t, 'effects');
  const classify = (source: string) => {
    put(root, { 'test.ts': "import './dep.ts';", 'dep.ts': source });
    const graph = makeGraph(root);
    return assessCacheability(closureVolatility(graph, graph.closure('test.ts')));
  };
  assert.deepEqual(classify("process.env['X'];"), { cacheable: true, blockedBy: [] });
  for (const [src, reason] of [
    ['process.env[k]', 'opaque-env'], ["import './missing.ts'", 'untracked'], ["import { spawn } from 'node:child_process'", 'subprocess'],
    ['fetch(url)', 'network'], ['process.env.GITHUB_REF', 'branch-ref'], ['writeFileSync(path, data)', 'cross-unit-write'],
    ["run('sudo')", 'sudo'], ["run('git log')", 'git-history'],
  ] as const) assert.deepEqual(classify(src), { cacheable: false, blockedBy: [reason] });
  assert.equal(assessCacheability(['network'], true).cacheable, true);
});
