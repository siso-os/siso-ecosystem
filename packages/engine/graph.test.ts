import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { moduleGraph, moduleSizes, modules, readGraph } from './graph.api.ts';
import { makePin, PIN_FILE } from './index.ts';

const TEXT = JSON.stringify({ nodes: ['a.ts', 'b.ts'], others: ['c.json'], specs: ['./b.ts', './c.json', './gone.ts'],
  edges: [0, 1, 3, 7, 0, 1, 2, 8, 1, 1], broken: [1, 2, 9, 0, 2, 4], opaque: [0, 12, 1, 13], sizes: [5, 0] });
const GRAPH = {
  files: ['a.ts', 'b.ts'],
  edges: [{ from: 'a.ts', to: 'b.ts', kind: 'reexport-type', idle: false, line: 7, spec: './b.ts' },
    { from: 'b.ts', to: 'c.json', kind: 'static', idle: true, line: 1, spec: './c.json' }],
  broken: [{ from: 'b.ts', spec: './gone.ts', line: 9 }, { from: 'a.ts', spec: './gone.ts', line: 4 }],
  opaque: [{ from: 'a.ts', spec: '<non-literal import()>', line: 12 }, { from: 'b.ts', spec: '<non-literal import()>', line: 13 }],
  sizes: new Map([['a.ts', 5], ['b.ts', 0]]),
};

test('the numbers of the program become names, kinds and lines', () => { assert.deepEqual(readGraph(TEXT), GRAPH); });

test('anything but a graph is refused, never read as a tree without imports', () => {
  const good = { nodes: ['a.ts'], others: [], specs: [], edges: [], broken: [], opaque: [], sizes: [3] };
  assert.deepEqual(readGraph(JSON.stringify(good)).files, ['a.ts']);
  const wrong = [
    ['nodes', [1]], ['others', undefined], ['specs', 'x'], ['edges', ['1']], ['broken', [1.5]], ['opaque', null], ['sizes', []],
  ] as const;
  for (const [key, bad] of wrong) {
    assert.throws(() => readGraph(JSON.stringify({ ...good, [key]: bad })), /gave no module graph/, key);
  }
  assert.throws(() => readGraph('[]'), /gave no module graph/);
});

test('the program is asked for the folder with the words given, and its failure is the caller\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-api-')), bin = join(dir, 'onepass'), said = join(dir, 'said');
  const program = (body: string): void => { writeFileSync(bin, `#!/bin/sh\necho "$@" > ${said}\n${body}\n`); chmodSync(bin, 0o755); };
  try {
    program(`echo '${TEXT}'`);
    assert.deepEqual(moduleGraph(bin, '/some/tree', { skip: ['dist', 'out'], unnamed: ['fixtures'] }), GRAPH);
    assert.equal(readFileSync(said, 'utf8'), 'live graph /some/tree --skip=dist,out --unnamed=fixtures\n');
    moduleGraph(bin, '/some/tree');
    assert.equal(readFileSync(said, 'utf8'), 'live graph /some/tree\n');
    program(`echo '${TEXT}'; echo "off=$SISO_LIVE_OFF" >> ${said}`);
    const env: NodeJS.ProcessEnv = { ...process.env }, was = process.env['NODE_TEST_CONTEXT'], live = process.env['SISO_LIVE'];
    delete process.env['SISO_LIVE'];
    const off = (): string => readFileSync(said, 'utf8').split('\n')[1] ?? '';
    delete env['SISO_LIVE_OFF'];
    try {
      process.env['NODE_TEST_CONTEXT'] = 'child';
      moduleGraph(bin, '/some/tree');
      assert.equal(off(), 'off=1', 'a test never asks the server: its reads would not be seen');
      moduleGraph(bin, '/some/tree', {}, env);
      assert.equal(off(), 'off=');
      process.env['SISO_LIVE'] = '1';
      moduleGraph(bin, '/some/tree');
      assert.equal(off(), 'off=', 'the caller says nobody watches');
      delete process.env['SISO_LIVE'];
      delete process.env['NODE_TEST_CONTEXT'];
      moduleGraph(bin, '/some/tree');
      assert.equal(off(), `off=${process.env['SISO_LIVE_OFF'] ?? ''}`);
    } finally {
      if (live !== undefined) process.env['SISO_LIVE'] = live;
      if (was === undefined) delete process.env['NODE_TEST_CONTEXT']; else process.env['NODE_TEST_CONTEXT'] = was;
    }
    program(`echo '${TEXT}'; echo "broken cannot read x" >&2; exit 2`);
    assert.throws(() => moduleGraph(bin, '/some/tree'), /no module graph of \/some\/tree: broken cannot read x/);
    assert.throws(() => moduleGraph(join(dir, 'none'), '/some/tree'), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sizes come one a file, and anything else is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-size-')), bin = join(dir, 'onepass');
  const program = (body: string): void => { writeFileSync(bin, `#!/bin/sh\n${body}\n`); chmodSync(bin, 0o755); };
  try {
    program('[ "$1 $2 $3" = "size a.ts b.tsx" ] && printf "3\\n0\\n"');
    assert.deepEqual(moduleSizes(bin, dir, ['a.ts', 'b.tsx']), [3, 0]);
    for (const wrong of ['printf "3\\n"', 'printf "3\\n\\n"', 'printf "3\\nx\\n"', 'printf "3\\n0\\n"; echo gone >&2; exit 1']) {
      program(wrong);
      assert.throws(() => moduleSizes(bin, dir, ['a.ts', 'b.tsx']), /no sizes of 2 files/, wrong);
    }
    assert.throws(() => moduleSizes(join(dir, 'none'), dir, ['a.ts']), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('another repo gets the graph and the sizes from the kit, and the first who asks starts the server', async (t) => {
  const kit = makeTmp(t, 'graph-kit'), out = makeTmp(t, 'graph-builds'), said = join(out, 'said');
  const bytes = Buffer.from(`#!/bin/sh
case "$1 $2" in
"version ") echo "one-pass 1";;
"live serve") echo serve >> ${said}; echo ready >&2;;
"live graph") echo "off=$SISO_LIVE_OFF" >> ${said}; echo '${TEXT}';;
"size a.ts") echo 7;; esac
`);
  put(kit, { 'package.json': '{"devDependencies":{"@ast-grep/cli":"1.0.0"}}', 'packages/engine/blood/main.blood': 'one', 'packages/engine/gitleaks.toml': '' });
  writeFileSync(join(out, 'onepass-toy'), bytes);
  writeFileSync(join(kit, PIN_FILE), JSON.stringify(makePin(kit, 'one-pass-toy', out, [])));
  const cache = makeTmp(t, 'graph-cache'), PATH = process.env['PATH'], ways = { machine: 'toy', cache, get: () => Promise.resolve(bytes) };
  const cases = [[{}, 'serve\noff=\n'], [{ CI: 'true' }, 'off=\n'], [{ SISO_LIVE: '0' }, 'off=\n'], [{ NODE_TEST_CONTEXT: 'child' }, 'off=1\n']] as const;
  for (const [env, lines] of cases) {
    writeFileSync(said, '');
    const m = await modules(kit, { ...ways, env: { PATH, ...env } });
    assert.deepEqual(m.graph('/some/tree'), GRAPH);
    assert.deepEqual(m.sizes(out, ['a.ts']), [7]);
    assert.equal(readFileSync(said, 'utf8'), lines, JSON.stringify(env));
  }
  writeFileSync(join(kit, 'packages/engine/blood/main.blood'), 'two');
  await assert.rejects(modules(kit, ways), /no module graph: its Blood source changed/);
});
