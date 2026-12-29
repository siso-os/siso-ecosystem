import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { auditTurn, shadow, symbolRecording } from './selection-audit.ts';
import { runSuite } from './suite.ts';
import { buildSymbolMap, symbolCacheDir, writeSymbolMap } from './symbol-select.ts';

test('changed suite expands literal references and an eighth uncached run overrides a warm pass', async t => {
  const root = makeTmp(t, 'literal');
  const file = 'test/literal.test.ts';
  put(root, {
    '.gitignore': '.out/\n', 'src/item.ts': 'export const n = 1;',
    [file]: "import { test } from 'node:test'; test('literal', () => { void 'item.ts'; });",
  });
  commit(root);
  const run = (changed: boolean) => runSuite({ ...options(root), changed });
  assert.equal((await run(false)).counts.pass, 1);
  assert.equal((await run(false)).counts.cached, 1);
  put(root, { 'src/item.ts': 'export const n = 2;' });
  const named = await run(true);
  assert.equal(named.counts.pass, 1);
  assert.match(named.files[0]?.reason ?? '', /named in source/);
  put(root, { '.out/test-cache/selection-turn.json': '7' });
  const audit = await run(true);
  assert.equal(audit.counts.pass, 1);
  assert.match(audit.files[0]?.reason ?? '', /uncached canary/);
});

function commit(root: string): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
}
const options = (root: string) => ({
  root, mode: 'cached', isolation: 'none', concurrency: 1, changed: false, base: 'HEAD', trace: 'off', timeoutMs: 10_000,
} as const);

test('symbol suite narrows only a warm graph, samples exclusions and falls back on a corrupt map', async t => {
  const root = makeTmp(t, 'symbol-audit'), file = 'test/b.test.ts';
  const src = 'export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n';
  put(root, {
    '.gitignore': '.out/\n', 'math.ts': src,
    [file]: "import { test } from 'node:test'; import { b } from '../math.ts'; test('b', () => { if (b() !== 2) throw Error('b'); });",
    'test/a.test.ts': "import { test } from 'node:test'; import { a } from '../math.ts'; test('a', () => { a(); });", // an edit nobody runs selects all
  });
  commit(root);
  const opts = options(root);
  const path = join(symbolCacheDir(root), 'symbol-map.json');
  writeSymbolMap(path, (await buildSymbolMap({ root, tests: ['test/a.test.ts', file] })).map);
  assert.equal((await runSuite(opts)).counts.pass, 2);
  put(root, { 'math.ts': src.replace('return 1', 'return 3') });
  const run = (sample: boolean) => {
    const turn = sample ? 5 : 1;
    assert.equal(shadow(file, turn), sample);
    put(root, { '.out/test-cache/selection-turn.json': String(turn - 1) });
    return runSuite({ ...opts, changed: true, select: 'symbol' });
  };
  assert.equal((await run(false)).counts.unaffected, 1);
  const audit = await run(true);
  assert.deepEqual([audit.counts.pass, audit.counts.fail, audit.counts.unaffected ?? 0], [2, 0, 0]);
  assert.match(audit.files.find((one) => one.file === file)?.reason ?? '', /symbol shadow/);
  put(root, { 'math.ts': src.replace('return 2', 'return 4'), '.out/symbol-select/symbol-map.json': '{' });
  assert.equal((await run(false)).counts.fail, 1);
});

test('only the actual workflow workspace uses its run number and read-only audits never advance local state', t => {
  const root = makeTmp(t, 'audit-turn'), dir = join(root, '.out/test-cache');
  const workflow = { GITHUB_WORKSPACE: root, GITHUB_RUN_NUMBER: '8' };
  assert.equal(auditTurn(dir, true, workflow), 8);
  assert.equal(auditTurn(dir, true, { ...workflow, GITHUB_RUN_NUMBER: '0' }), 1);
  assert.equal(auditTurn(dir, true, { ...workflow, GITHUB_RUN_NUMBER: '1.5' }), 1);
  assert.equal(auditTurn(dir, true, { ...workflow, GITHUB_WORKSPACE: dir }), 1);
  put(root, { '.out/test-cache/selection-turn.json': '3' });
  assert.equal(auditTurn(dir, true, {}), 4);
  assert.equal(auditTurn(dir, false, {}), 4);
  assert.equal(auditTurn(dir, true, {}), 5);
  put(root, { '.out/test-cache/selection-turn.json': '-1' });
  assert.equal(auditTurn(dir, true, {}), 1);
});

test('foreign runtimes and invalid recorded ranges cannot justify dropping a test', t => {
  const root = makeTmp(t, 'audit-map');
  const record = (node: string, r: number[][]) => put(root, {
    '.out/symbol-select/symbol-map.json': { schema: 'siso.symbol-map/1', node, tests: {}, cover: { file: { unit: { h: '1', r } } } },
  });
  const messages: string[] = [];
  const warn = (message: string) => { messages.push(message); };
  assert.equal(symbolRecording(root, warn), null);
  assert.match(messages.pop() ?? '', /missing.*using graph/);
  put(root, { '.out/symbol-select/symbol-map.json': '{' });
  assert.equal(symbolRecording(root, warn), null);
  assert.match(messages.pop() ?? '', /unreadable.*using graph/);
  record('v0.0.1', [[1, 2]]);
  assert.equal(symbolRecording(root), null);
  for (const bad of [[], [[0, 1]], [[3, 2]]]) {
    record(process.version, bad);
    assert.equal(symbolRecording(root), null);
  }
});
