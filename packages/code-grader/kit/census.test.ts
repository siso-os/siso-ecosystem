import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { censusAt, formatCensusText, parseCensusConfig } from './census.ts';
import type { CensusConfig } from './census.ts';

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function repo(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'census-'));
  made.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const config: CensusConfig = { entrypoints: ['bin/*.mjs'], maxUnused: 0 };
const CLEAN = {
  'bin/start.mjs': "import { serve } from '../src/serve.ts';\nserve();\n",
  'src/serve.ts': "import { send } from './adapters/send';\nexport const serve = () => send();\n",
  'src/adapters/send.ts': 'export const send = () => 1;\n',
  'src/serve.test.ts': "import { serve } from './serve.ts';\nserve();\n",
};

test('a clean tree passes: every file is loaded by production, including through a .mjs launcher', () => {
  const r = censusAt(repo(CLEAN), config);
  assert.deepEqual(r.failures, []);
  assert.equal(r.counts['production'], 3);
  assert.deepEqual(r.chainFor('src/adapters/send.ts'), ['bin/start.mjs', 'src/serve.ts', 'src/adapters/send.ts']);
});

test('planted fault: an adapter built and tested but never wired is named and fails', () => {
  const r = censusAt(repo({
    ...CLEAN,
    'src/adapters/real.ts': 'export const real = () => 2;\n',
    'src/adapters/real.test.ts': "import { real } from './real.ts';\nreal();\n",
    'src/adapters/forgotten.ts': 'export const forgotten = 3;\n',
  }), config);
  const use = new Map(r.files.map((f) => [f.file, f.use]));
  assert.equal(use.get('src/adapters/real.ts'), 'tests');
  assert.equal(use.get('src/adapters/forgotten.ts'), 'nothing');
  assert.ok(r.failures.some((f) => f.startsWith('UNUSED 2 ')), r.failures.join(','));
  assert.match(formatCensusText(r), /can be deleted \(1\):\n {2}src\/adapters\/forgotten\.ts/);
});

test('types, tools, off groups and files only named in text are told apart from dead ones', () => {
  const r = censusAt(repo({
    ...CLEAN,
    'src/serve.ts': "import type { Shape } from './shape.ts';\nimport { spawn } from 'node:child_process';\n"
      + "export const serve = (s?: Shape) => spawn('node', ['jobs/worker.ts', String(s)]);\n",
    'src/adapters/send.ts': "import { serve } from '../serve.ts';\nexport const send = serve;\n",
    'src/shape.ts': 'export type Shape = string;\n',
    'jobs/worker.ts': 'export const work = 1;\n',
    'ops/tool.ts': "import { x } from '../src/helper.ts';\nconsole.log(x);\n",
    'src/helper.ts': 'export const x = 1;\n',
    'bin/second.ts': "import '../src/second-only.ts';\n",
    'src/second-only.ts': 'export {};\n',
  }), { entrypoints: ['bin/start.mjs'], tools: ['ops'], groups: [{ name: 'off', entrypoints: ['bin/second.ts'] }] });
  const use = new Map(r.files.map((f) => [f.file, f.use]));
  assert.equal(use.get('src/shape.ts'), 'types');
  assert.equal(use.get('src/helper.ts'), 'tools');
  assert.equal(use.get('src/second-only.ts'), 'off');
  assert.equal(use.get('jobs/worker.ts'), 'named');
});

test('broken imports and imports the graph cannot follow are reported, and a page stands for its script', () => {
  const r = censusAt(repo({
    'index.html': '<script type="module" src="/src/main.ts"></script>\n',
    'src/main.ts': "import './gone.ts';\nimport './look.css';\nexport const load = (n: string) => import(`./pages/${n}.ts`);\n",
    'src/look.css': '',
  }), { entrypoints: ['index.html'] });
  assert.deepEqual(r.broken.map((b) => b.spec), ['./gone.ts']);
  assert.deepEqual(r.opaque.map((o) => o.from), ['src/main.ts']);
  assert.equal(r.counts['production'], 1);
});

test('a script a note tells you to run, and what it loads, are not called dead', () => {
  const files = { ...CLEAN, 'README.md': 'Run `node check/validate.mjs`.\n', 'check/validate.mjs': "import './rules.mjs';\n", 'check/rules.mjs': '' };
  const r = censusAt(repo(files), { entrypoints: ['bin/start.mjs'], maxUnused: 0 });
  assert.equal(r.counts['named'], 2);
  assert.equal(r.counts['nothing'], 0);
  assert.deepEqual(r.failures, []);
});

test('a .js import of a .tsx file is followed, not called broken', () => {
  const r = censusAt(repo({ 'src/main.ts': "import './badge.js';\n", 'src/badge.tsx': 'export {};\n' }), { entrypoints: ['src/main.ts'] });
  assert.deepEqual(r.broken, []);
  assert.equal(r.counts['production'], 2);
});

test('nothing seen is not measured, never a pass', () => {
  const r = censusAt(repo({ 'README.md': 'empty\n' }), { entrypoints: ['bin/start.ts'] });
  assert.equal(r.measured, false);
  assert.ok(r.failures.some((f) => f.startsWith('MISSING_ENTRYPOINT')));
  assert.match(formatCensusText(r), /NOT MEASURED/);
  assert.equal(typeof parseCensusConfig({ entrypoints: [] }), 'string');
  assert.equal(typeof parseCensusConfig({ entrypoints: ['a.ts'], groups: [{ name: 'nothing', entrypoints: [] }] }), 'string');
});
