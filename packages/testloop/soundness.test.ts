import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { git, makeTmp, put } from '../../test-support/harness.ts';
import { changedFiles, changedPaths, siblingTests } from './changed.ts';
import type { Changed } from './changed.ts';
import { classify } from './classify.ts';
import { makeGraph, type Graph } from './graph.ts';
import { select, selectFor, type Candidate, type SelectOptions } from './select.ts';
import { lexJs } from '../scan/index.ts';
import { closureVolatility } from './volatility.ts';

// One commit for every case that asks git: a case takes a copy. test.ts, two.ts and meta.ts are the tests whose imports are followed.
const base = mkdtempSync(join(tmpdir(), 'bedrock-reach-base-'));
after(() => { rmSync(base, { recursive: true, force: true }); });
put(base, { 'test.ts': '', 'two.ts': "import './old';", 'meta.ts': "import { readFileSync } from 'node:fs'; readFileSync('unrelated');",
  'old.ts': 'export const x = 1;', 'old.js': 'export {};', 'old.test.ts': "import './old.ts';", 'package.json': { version: '1' } });
git(base, 'init', '-q', '--template=');
git(base, 'add', '.');
git(base, 'commit', '-qm', 'before');
function committed(t: TestContext): string {
  const root = makeTmp(t, 'reach');
  cpSync(base, root, { recursive: true });
  return root;
}
/** Files alone, for what is read off them without git. */
function files(t: TestContext, source: string): string {
  const root = makeTmp(t, 'reach');
  put(root, { 'test.ts': source, 'old.ts': 'export const x = 1;' });
  return root;
}

test('S1 a staged rename reaches both paths, including the old sibling', (t) => {
  const root = committed(t);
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

const since = (root: string): Changed => {
  const ch = changedPaths(root, 'HEAD');
  assert.ok(!('error' in ch));
  return ch;
};
function selected(root: string, ch: Changed, entry: Candidate['found']['entry'], file = 'test.ts'): string[] {
  const closure = makeGraph(root).closure(file), found = { hit: false, reason: 'stale', entry } as const;
  return selectFor([{ file, closure, found }], ch, 'cached').toRun.map((r) => r.file);
}

test('a cold run asks every file, remembered or not; a cached one only the file whose verdict no longer holds', () => {
  const closure = makeGraph(base).closure('test.ts');
  const entry = { mode: 'trace', file: 'kept.ts', inputs: [], states: [], key: 'k', salt: 's', tests: 1, ms: 1 } as const;
  const kept = { file: 'kept.ts', closure, found: { hit: true, entry } } as const;
  const old = { file: 'old.ts', closure, found: { hit: false, reason: 'stale', entry: null } } as const;
  const names = (mode: SelectOptions['mode']): string[] => selectFor([kept, old], null, mode).toRun.map((r) => r.file);
  assert.deepEqual([names('cold'), names('cached')], [['kept.ts', 'old.ts'], ['old.ts']]);
});

test('S2 a deleted graph input still reaches a stale entry after resolution switches to a different file', (t) => {
  const root = committed(t);
  assert.ok(makeGraph(root).closure('two.ts').files.includes('old.ts'));
  rmSync(join(root, 'old.ts'));
  assert.ok(makeGraph(root).closure('two.ts').files.includes('old.js'));
  // The alternate resolution is already committed, so only the old input can reach this test.
  const ch = since(root);
  assert.deepEqual(selected(root, ch, null, 'two.ts'), []);
  assert.deepEqual(selected(root, ch, { mode: 'graph', file: 'two.ts', inputs: [{ path: 'old.ts', kind: 'O' }],
    states: ['before'], key: 'k', salt: 's', tests: 1, ms: 1 }, 'two.ts'), ['two.ts']);
});

test('S3 a missing transitive relative import forces selection without prior inputs', (t) => {
  const root = files(t, "import './old.ts';");
  put(root, { 'old.ts': "import { x } from './missing.ts';\nimport '../gone.js';\nimport 'node:path';" });
  assert.deepEqual(makeGraph(root).closure('test.ts').unresolved, ['../gone.js', './missing.ts']);
  assert.deepEqual(selected(root, { paths: ['unrelated.md'], manifests: false }, null), ['test.ts']);
});

test('S4 inline type bindings preserve runtime loads, unlike a type-only declaration', (t) => {
  const root = files(t, "import { type X } from './old.ts';\nimport type { Y } from './none.ts';");
  put(root, { 'old.ts': "import 'node:path';\nexport type X = string;\nglobalThis.loaded = true;" });
  const closure = makeGraph(root).closure('test.ts');
  assert.deepEqual(closure.files, ['old.ts', 'test.ts']);
  assert.deepEqual(closure.unresolved, []);
  assert.deepEqual(selected(root, { paths: ['old.ts'], manifests: false }, null), ['test.ts']);
});

test('V-03 builtin access and fetch taint both graph I/O and isolation through imports', (t) => {
  const root = files(t, "import './old.ts';");
  for (const code of ["process.getBuiltinModule('fs');", "fetch('data:,ok');", "globalThis.fetch ('data:,ok');"]) {
    put(root, { 'old.ts': code });
    const graph = makeGraph(root);
    assert.match(graph.closure('test.ts').io ?? '', /old.ts:1 uses global I\/O/);
    assert.equal(classify(graph, 'test.ts').isolation, 'process');
  }
});

test('planted network and host imports taint graph I/O, bare or with node:, direct or two imports down', (t) => {
  const root = files(t, "import './old.ts';");
  for (const name of ['net', 'http', 'https', 'http2', 'tls', 'dns', 'dns/promises', 'dgram', 'os']) {
    for (const code of [`import x from 'node:${name}';`, `import { x } from "${name}";`, `await import('node:${name}');`, `require('${name}');`]) {
      put(root, { 'old.ts': `export { y } from './deep.ts';`, 'deep.ts': `${code}\nexport const y = 1;` });
      assert.equal(makeGraph(root).closure('test.ts').io, `deep.ts:1 imports node:${name}`, code);
    }
  }
  put(root, { 'deep.ts': "import { x } from './network.ts';\nimport { join } from 'node:path';\nexport const y = 'http';",
    'network.ts': 'export const x = 1;' });
  assert.equal(makeGraph(root).closure('test.ts').io, null);
});

test('quoted fixture imports and directory URLs do not make a healthy closure unresolved', (t) => {
  const root = files(t, [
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
  const root = files(t, [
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
  const root = committed(t);
  put(root, { 'package.json': { version: '2' }, 'docs/proof/a.json': {}, '.siso/receipts/features/b.json': {}, 'docs/flywheel/RUN-2.json': {} });
  const ch = since(root);
  assert.deepEqual(selected(root, ch, null, 'meta.ts'), []);
  for (const path of ['package.json', 'docs/proof/a.json', '.siso/receipts/features/b.json', 'docs/flywheel/RUN-2.json']) {
    const entry = { mode: 'trace', file: 'meta.ts', inputs: [{ path, kind: 'O' }], states: ['before'], key: 'k', salt: 's', tests: 1, ms: 1 } as const;
    assert.deepEqual(selected(root, ch, entry, 'meta.ts'), ['meta.ts']);
  }
  put(root, { 'package.json': { version: '2', dependencies: { dep: '1' } } });
  const row = { file: 'meta.ts', closure: makeGraph(root).closure('meta.ts'), found: { hit: false, reason: 'stale', entry: null } } as const;
  const asked = (more: Partial<SelectOptions>): unknown => select([row], { root, changed: true, mode: 'cached', base: 'HEAD', ...more });
  assert.deepEqual(asked({}), { toRun: [row], unaffected: new Set() });
  assert.match(JSON.stringify(asked({ base: 'gone' })), /git diff gone failed/);
});

test('graph, classify, and closureVolatility memoize per file and stay identical with or without graph.lex', (t) => {
  const root = makeTmp(t, 'memo-parity');
  put(root, {
    'shared.ts': [
      "import { readFileSync } from 'node:fs';",
      "import 'node:https';",
      'export const stamp = Date.now();',
      'export const env = process.env;',
      'export function run() { process.exitCode = 1; readFileSync("x"); }',
    ].join('\n'),
    'barrel.ts': "export { run, stamp } from './shared.ts';",
    'a.test.ts': "// @isolated\nimport { run } from './barrel.ts';\nrun();",
    'b.test.ts': "import { stamp } from './barrel.ts';\nimport './shared.ts';\nvoid stamp;",
  });
  const g = makeGraph(root);
  assert.equal(g.text('does-not-exist.ts'), '');
  assert.equal(g.lex?.('shared.ts'), g.lex?.('shared.ts'));
  const lexCounts = new Map<string, number>();
  const withSpy: Graph = {
    closure: g.closure,
    text: g.text,
    lex: (file) => {
      lexCounts.set(file, (lexCounts.get(file) ?? 0) + 1);
      return lexJs(g.text(file), /[jt]sx$/.test(file));
    },
  };
  const withoutLex: Graph = { closure: g.closure, text: g.text };
  for (const file of ['a.test.ts', 'b.test.ts']) {
    assert.deepEqual(classify(withSpy, file), classify(withoutLex, file));
    assert.deepEqual(classify(g, file), classify(withoutLex, file));
    const c = g.closure(file);
    assert.deepEqual(closureVolatility(withSpy, c), closureVolatility(withoutLex, c));
    assert.deepEqual(closureVolatility(g, c), closureVolatility(withoutLex, c));
  }
  assert.equal(lexCounts.get('shared.ts'), 1);
  assert.equal(lexCounts.get('a.test.ts'), 1);
  assert.equal(lexCounts.get('b.test.ts'), 1);
});
