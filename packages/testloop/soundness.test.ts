import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { git, makeTmp, put } from '../../test-support/harness.ts';
import { changedFiles, changedPaths, siblingTests } from './changed.ts';
import { classify } from './classify.ts';
import { makeGraph } from './graph.ts';
import { select, type Candidate } from './select.ts';

function fixture(t: TestContext, source: string): string {
  const root = makeTmp(t, 'reach');
  git(root, 'init', '-q');
  put(root, { 'test.ts': source, 'old.ts': 'export const x = 1;', 'old.test.ts': "import './old.ts';" });
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'before');
  return root;
}

test('S1 a staged rename reaches both paths, including the old sibling', (t) => {
  const root = fixture(t, '');
  git(root, 'mv', 'old.ts', 'new name.ts');
  assert.deepEqual(changedFiles(root), ['new name.ts', 'old.ts']);
  assert.deepEqual(changedPaths(root, 'HEAD'), { paths: ['new name.ts', 'old.ts'], manifests: false });
  assert.deepEqual(siblingTests(root, 'old.ts'), ['old.test.ts']);
  assert.deepEqual(siblingTests(root, 'old.test.ts'), ['old.test.ts']);
  put(root, { 'packages/a/a.test.ts': '', 'test/n.test.ts': '' });
  assert.deepEqual(siblingTests(root, 'packages/a/src/b.ts'), ['packages/a/a.test.ts']);
  assert.deepEqual(siblingTests(root, 'src/n.ts'), ['test/n.test.ts']);
  assert.deepEqual(siblingTests(root, 'unknown.ts'), []);
});

function selected(root: string, entry: Candidate['found']['entry']): string[] {
  const file = 'test.ts', closure = makeGraph(root).closure(file);
  const found = { hit: false, reason: 'stale', entry } as const;
  const result = select([{ file, closure, found }], { root, changed: true, mode: 'cached', base: 'HEAD' });
  assert.ok('toRun' in result);
  return result.toRun.map((r) => r.file);
}

test('S2 a deleted graph input still reaches a stale entry after resolution switches to a different file', (t) => {
  const root = fixture(t, "import './old';");
  assert.ok(makeGraph(root).closure('test.ts').files.includes('old.ts'));
  rmSync(join(root, 'old.ts'));
  // The alternate resolution is already committed, so only the old input can reach this test.
  put(root, { 'old.js': 'export {};' });
  git(root, 'add', 'old.js');
  git(root, 'commit', '-qm', 'alternate');
  assert.deepEqual(selected(root, null), []);
  assert.deepEqual(selected(root, { mode: 'graph', file: 'test.ts', inputs: [{ path: 'old.ts', kind: 'O' }],
    states: ['before'], key: 'k', salt: 's', tests: 1, ms: 1 }), ['test.ts']);
});

test('S3 a missing transitive relative import forces selection without prior inputs', (t) => {
  const root = fixture(t, "import './old.ts';");
  put(root, { 'old.ts': "import { x } from './missing.ts';\nimport '../gone.js';\nimport 'node:path';" });
  git(root, 'commit', '-qam', 'dangling');
  put(root, { 'unrelated.md': 'changed' });
  assert.deepEqual(makeGraph(root).closure('test.ts').unresolved, ['../gone.js', './missing.ts']);
  assert.deepEqual(selected(root, null), ['test.ts']);
});

test('S4 inline type bindings preserve runtime loads, unlike a type-only declaration', (t) => {
  const root = fixture(t, "import { type X } from './old.ts';\nimport type { Y } from './none.ts';");
  put(root, { 'old.ts': "import 'node:path';\nexport type X = string;\nglobalThis.loaded = true;" });
  const closure = makeGraph(root).closure('test.ts');
  assert.deepEqual(closure.files, ['old.ts', 'test.ts']);
  assert.deepEqual(closure.unresolved, []);
  assert.deepEqual(selected(root, null), ['test.ts']);
});

test('V-03 builtin access and fetch taint both graph I/O and isolation through imports', (t) => {
  const root = fixture(t, "import './old.ts';");
  for (const code of ["process.getBuiltinModule('fs');", "fetch('data:,ok');", "globalThis.fetch ('data:,ok');"]) {
    put(root, { 'old.ts': code });
    const graph = makeGraph(root);
    assert.match(graph.closure('test.ts').io ?? '', /old.ts:1 uses global I\/O/);
    assert.equal(classify(graph, 'test.ts').isolation, 'process');
  }
});

test('quoted fixture imports and directory URLs do not make a healthy closure unresolved', (t) => {
  const root = fixture(t, [
    "const example = \"import './fiction.ts';\";",
    "const dir = new URL('./', import.meta.url);",
    "const data = new URL('./old.ts', import.meta.url);",
    "const source = `import { value } from './missing.ts';`;",
    "const actual = require('./real-missing.ts');",
  ].join('\n'));
  const closure = makeGraph(root).closure('test.ts');
  assert.deepEqual(closure.unresolved, ['./real-missing.ts']);
  assert.deepEqual(closure.files, ['old.ts', 'test.ts']);
});

test('S5 lexer keeps comment-like strings, escapes, regex, division, and template expressions distinct from comments', (t) => {
  const root = fixture(t, [
    "const a = 'a // b', b = \"src/*\", c = 'it\\'s // fine';",
    "const d = `// ${6 / 2} /*`; const e = /[/*]/; // require('./comment.ts')",
    "/* import './block.ts'; */ import './old.ts';",
    "const label = `ok ${process.env.KEY}`; process.env['STATIC'];",
    "const text = 'process.env[fake]'; // process.env",
  ].join('\n'));
  const c = makeGraph(root).closure('test.ts');
  assert.deepEqual(c.files, ['old.ts', 'test.ts']);
  assert.deepEqual(c.unresolved, []);
  assert.deepEqual(c.env, ['KEY', 'STATIC']);
  assert.equal(c.envOpaque, false);
  for (const src of ['const { X } = process.env;', 'const all = process.env;', 'const x = process.env[k];', 'const x = process . env[fn()];']) {
    put(root, { 'old.ts': src });
    assert.equal(makeGraph(root).closure('test.ts').envOpaque, true, src);
  }
});

test('version and generated JSON edits reach declarations and traced inputs, resolving fields still reach everyone', (t) => {
  const root = fixture(t, "import { readFileSync } from 'node:fs'; readFileSync('unrelated');");
  put(root, { 'package.json': { version: '1' } });
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'manifest');
  put(root, { 'package.json': { version: '2' }, 'docs/proof/a.json': {}, '.siso/receipts/features/b.json': {}, 'docs/flywheel/RUN-2.json': {} });
  assert.deepEqual(selected(root, null), []);
  for (const path of ['package.json', 'docs/proof/a.json', '.siso/receipts/features/b.json', 'docs/flywheel/RUN-2.json']) {
    const entry = { mode: 'trace', file: 'test.ts', inputs: [{ path, kind: 'O' }], states: ['before'], key: 'k', salt: 's', tests: 1, ms: 1 } as const;
    assert.deepEqual(selected(root, entry), ['test.ts']);
  }
  put(root, { 'package.json': { version: '2', dependencies: { dep: '1' } } });
  assert.deepEqual(selected(root, null), ['test.ts']);
});
