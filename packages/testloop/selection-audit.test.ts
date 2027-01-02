import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/harness.ts';
import { auditTurn, DEFAULT_SHADOW_BPS, judgeShadow, shadow, shadowCanary, shadowSample, symbolRecording } from './selection-audit.ts';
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
  assert.equal(audit.counts.pass, 1); // the other one is still cached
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

const names = (n: number, prefix = 'pkg/t'): string[] => Array.from({ length: n }, (_, i) => `${prefix}${String(i)}.test.ts`);

test('the commit-seeded shadow sample is deterministic per seed, rotates across seeds and holds its 5% rate', () => {
  const skipped = names(10_000);
  const a = shadowSample(skipped, 'a'.repeat(40));
  assert.deepEqual(shadowSample(skipped, 'a'.repeat(40)), a, 'a rerun of one head audits the same files');
  assert.equal(DEFAULT_SHADOW_BPS, 500);
  assert.ok(a.length >= 400 && a.length <= 600, `500 bps of 10000 should be about 500, got ${String(a.length)}`);
  const b = new Set(shadowSample(skipped, 'b'.repeat(40)));
  const overlap = a.filter((t) => b.has(t)).length;
  assert.ok(overlap < a.length / 4, `a new head must audit other files (overlap ${String(overlap)} of ${String(a.length)})`);
  assert.deepEqual(a, skipped.filter((t) => a.includes(t)), 'input order is kept');
  assert.deepEqual(shadowSample(skipped, 'seed', 0), []);
  assert.deepEqual(shadowSample(skipped, 'seed', 10_000), skipped);
  for (const bad of [-1, 10_001, 1.5, Number.NaN]) assert.throws(() => shadowSample(skipped, 'seed', bad), RangeError);
  assert.throws(() => shadowSample(skipped, '', 500), /non-empty/);
});

test('the uncached canary is ceil(n/8) of the sample, disjoint from the cached rest, stable per sample and rotating', () => {
  assert.deepEqual(shadowCanary([]), { canary: [], cached: [] });
  for (const [n, k] of [[1, 1], [8, 1], [9, 2], [16, 2], [17, 3], [80, 10]] as const) {
    const sample = names(n);
    const { canary, cached } = shadowCanary(sample);
    assert.equal(canary.length, k, `${String(n)} files -> ${String(k)} canary`);
    assert.equal(canary.length + cached.length, n);
    assert.deepEqual([...canary, ...cached].toSorted(), sample.toSorted(), 'every sampled file is audited once');
    assert.deepEqual(canary, sample.filter((f) => canary.includes(f)), 'input order is kept');
    assert.deepEqual(shadowCanary(sample), { canary, cached });
  }
  const picks = new Set(Array.from({ length: 12 }, (_, i) => shadowCanary(names(16, `s${String(i)}/t`)).canary.map((f) => f.replace(/^s\d+\//, '')).join()));
  assert.ok(picks.size > 1, 'the canary rotates with the sample');
});

test('judgeShadow fails on a false skip, names a cache gap, and never counts an audit that did not run fresh', () => {
  const plan = { canary: ['c.test.ts'], cached: ['a.test.ts', 'b.test.ts'] };
  const ok = (file: string, over: Partial<{ ok: boolean; fromCache: boolean; hadReceipt: boolean }> = {}) =>
    ({ file, ok: true, fromCache: false, hadReceipt: false, ...over });
  const green = judgeShadow(plan, [ok('c.test.ts'), ok('a.test.ts', { fromCache: true }), ok('b.test.ts')]);
  assert.deepEqual({ ok: green.ok, lines: green.lines }, { ok: true, lines: [] });
  const skip = judgeShadow(plan, [ok('c.test.ts'), ok('a.test.ts', { ok: false }), ok('b.test.ts')]);
  assert.equal(skip.ok, false);
  assert.deepEqual(skip.falseSkips, ['a.test.ts']);
  assert.deepEqual(skip.cacheGaps, []);
  const gap = judgeShadow(plan, [ok('c.test.ts', { ok: false, hadReceipt: true }), ok('a.test.ts'), ok('b.test.ts')]);
  assert.deepEqual([gap.ok, gap.falseSkips, gap.cacheGaps], [false, ['c.test.ts'], ['c.test.ts']]);
  assert.match(gap.lines.join('\n'), /observer missed/);
  // Planted: a canary the cache served and a sampled file that never ran are audits that did not happen, not passes.
  const served = judgeShadow(plan, [ok('c.test.ts', { fromCache: true }), ok('a.test.ts')]);
  assert.deepEqual([served.ok, served.unaudited], [false, ['c.test.ts', 'b.test.ts']]);
});

test('a selector that drops a dependent test is caught by the shadow sample of what it skipped', () => {
  const all = ['core/money.test.ts', 'core/tax.test.ts', 'ui/page.test.ts', 'ui/list.test.ts'];
  // Planted selector bug: tax.test.ts imports the changed file but the graph lost the edge.
  const selected = new Set(['core/money.test.ts']);
  const skipped = all.filter((t) => !selected.has(t));
  const sample = shadowSample(skipped, 'f'.repeat(40), 10_000);
  const plan = shadowCanary(sample);
  const runs = sample.map((file) => ({ file, ok: file !== 'core/tax.test.ts', fromCache: false, hadReceipt: false }));
  const verdict = judgeShadow(plan, runs);
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.falseSkips, ['core/tax.test.ts']);
});
