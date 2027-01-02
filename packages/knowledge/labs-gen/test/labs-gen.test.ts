import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeSource, parseEndpoints, parseExports, parseImports } from '../src/extract.ts';
import { lineIndex, strip } from '../src/strip.ts';
import { loadLayers } from '../src/layers.ts';
import { scanRepo } from '../src/scan.ts';
import { buildGraph } from '../src/graph.ts';
import { featuresView, isMissing } from '../src/cockpit.ts';
import { inputsSha } from '../../../truth/index.ts';
import { generate } from '../src/generate.ts';
import { renderHtml } from '../src/render.ts';
import { buildModel } from '../src/model.ts';
import { makeTmp, put, runTs } from '../../../../test-support/support.ts';

const ends = (code: string) => parseEndpoints(strip(code).code, lineIndex(code)).map((e) => `${e.method} ${e.path}`);
const TODAY = '2026-12-09';
const GEN = 'packages/knowledge/labs-gen/bin/siso-labs-gen.ts';

describe('endpoint extraction: the false `PUT /` is gone', () => {
  test('RED regression: a Set-like `s.put("/")` is not an HTTP endpoint', () => {
    assert.deepEqual(ends("const s = makeStore(); s.put('/'); s.get('/x'); cache.delete('/a');"), []);
  });
  test('GREEN: a receiver named like a router is an endpoint', () => {
    assert.deepEqual(
      ends("app.put('/x', h);\nrouter.get('/users/:id', h);\nv2Api.post('/orders', h);\nadminRoutes.delete('/k', h);"),
      ['PUT /x', 'GET /users/:id', 'POST /orders', 'DELETE /k'],
    );
  });
  test('createRoute({ method, path }) is read with a brace matcher, nested objects included', () => {
    assert.deepEqual(ends("createRoute({ method: 'post', path: '/things', request: { body: { content: {} } }, responses: {} });"), ['POST /things']);
  });
  test('a route inside a comment or a string is not an endpoint', () => {
    assert.deepEqual(ends("// app.get('/no')\nconst s = \"app.get('/no')\";\n/* router.post('/no') */"), []);
  });
  test('a path must start with a slash', () => { assert.deepEqual(ends("app.get('x'); app.get(name);"), []); });
  test('line numbers point at the call', () => {
    const src = "a\n\napp.get('/z');";
    assert.equal(parseEndpoints(strip(src).code, lineIndex(src))[0]?.line, 3);
  });
});

describe('imports and exports', () => {
  test('static, side-effect, type-only, dynamic, require and re-export imports', () => {
    const src = [
      "import a from './a.ts';", "import './b.ts';", "import type { T } from './c.ts';",
      "const d = await import('./d.ts');", "const e = require('./e.cjs');",
      "export * from './f.ts';", "export { g } from './g.ts';",
    ].join('\n');
    const i = analyzeSource(src).imports;
    assert.deepEqual(i.map((x) => x.spec), ['./a.ts', './b.ts', './c.ts', './d.ts', './e.cjs', './f.ts', './g.ts']);
    assert.equal(i.find((x) => x.spec === './c.ts')?.typeOnly, true);
    assert.equal(i.find((x) => x.spec === './a.ts')?.typeOnly, false);
  });
  test('an import in a comment or template literal is ignored', () => {
    assert.deepEqual(analyzeSource("// import x from './no.ts'\nconst t = `import y from './no2.ts'`;").imports, []);
  });
  test('exports: declarations, lists, defaults and re-exports', () => {
    const src = [
      'export function f() {}', 'export const k = 1;', 'export type T = 1;', 'export interface I {}',
      'export { a, b as c };', 'export default 1;', "export * as ns from './n.ts';",
    ].join('\n');
    const names = analyzeSource(src).exports.map((e) => e.name).toSorted();
    assert.deepEqual(names, ['I', 'T', 'a', 'c', 'default', 'f', 'k', 'ns']);
  });
  test('loc counts code lines only', () => { assert.equal(analyzeSource('// c\n\nconst a = 1;\n/* x\n y */\nconst b = 2;\n').loc, 2); });
  test('parse helpers accept raw stripped code', () => {
    const code = "import x from './x.ts';\nexport const y = 1;";
    assert.equal(parseImports(code, lineIndex(code)).length, 1);
    assert.equal(parseExports(code, lineIndex(code)).length, 1);
  });
});

describe('layers.json is read properly', () => {
  test('a module takes its layer from layers.json packages (kit root file)', (t) => {
    const d = makeTmp(t);
    put(d, {
      'layers.json': { order: ['core', 'shell'], packages: { 'packages/a': 'core', 'packages/b': 'shell' } },
      'packages/a/index.ts': 'export const a = 1;',
      'packages/b/index.ts': "import { a } from '../a/index.ts'; export const b = a;",
    });
    const s = scanRepo(d);
    assert.deepEqual(s.modules.map((m) => [m.id, m.layer]), [['packages/a', 'core'], ['packages/b', 'shell']]);
    assert.equal(s.layers.source, 'layers.json');
  });
  test('falls back to packages/lint/layers.json', (t) => {
    const d = makeTmp(t);
    put(d, { 'packages/lint/layers.json': { order: ['x', 'y'], packages: { 'packages/a': 'y' } }, 'packages/a/index.ts': 'export {}' });
    assert.equal(loadLayers(d).source, 'packages/lint/layers.json');
    assert.equal(scanRepo(d).modules.find((m) => m.id === 'packages/a')?.layer, 'y');
  });
  test('a module that names a layer outside "order" is an error, not a silent null', (t) => {
    const d = makeTmp(t);
    put(d, { 'layers.json': { order: ['core'], packages: { 'packages/a': 'nope' } } });
    assert.throws(() => loadLayers(d), /names layer "nope"/);
  });
});

describe('walls: layer inversions and cycles are RED, a clean tree is GREEN', () => {
  const tree = (coreSrc: string) => ({
    'layers.json': { order: ['core', 'shell'], packages: { 'packages/core': 'core', 'packages/shell': 'shell' } },
    'packages/core/index.ts': coreSrc, 'packages/shell/index.ts': 'export const s = 1;',
  });
  test('GREEN: shell importing core is allowed', (t) => {
    const d = makeTmp(t);
    put(d, { ...tree('export const c = 1;'), 'packages/shell/index.ts': "import { c } from '../core/index.ts'; export const s = c;" });
    const g = buildGraph(scanRepo(d));
    assert.deepEqual([g.cycles.length, g.inversions.length], [0, 0]);
  });
  test('RED: core importing shell is a layer inversion with file and line', (t) => {
    const d = makeTmp(t);
    put(d, tree("\nimport { s } from '../shell/index.ts';\nexport const c = s;"));
    const g = buildGraph(scanRepo(d));
    assert.equal(g.inversions.length, 1);
    assert.equal(g.inversions[0]?.file, 'packages/core/index.ts');
    assert.equal(g.inversions[0]?.line, 2);
    assert.ok(g.unitEdges.some((e) => e.bad));
  });
  test('RED: a file cycle is reported with its path', (t) => {
    const d = makeTmp(t);
    put(d, { 'packages/a/index.ts': "import './b.ts';", 'packages/a/b.ts': "import './index.ts';" });
    const g = buildGraph(scanRepo(d));
    assert.equal(g.cycles.length, 1);
    assert.match(g.cycles[0]?.path.join(' ') ?? '', /index\.ts.*b\.ts|b\.ts.*index\.ts/);
  });
  test('the CLI exits 1 on a wall violation and still writes the page', (t) => {
    const d = makeTmp(t);
    put(d, tree("import { s } from '../shell/index.ts'; export const c = s;"));
    const r = runTs(GEN, ['--repo', d, '--out', '.out/docs', '--today', TODAY]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(readFileSync(join(d, '.out/docs/index.html'), 'utf8'), /layer inversion/);
  });
});

describe('feature matrix: read-only, derived from the contract', () => {
  const fixture = (d: string) => put(d, {
    'feature-map.json': {
      version: 2,
      features: [{
        id: 'a.one', module: 'a', kind: 'flow', title: 'One', harm: 2,
        paths: ['packages/a/*.ts'], verifier: 'node --test packages/a/a.test.ts', planted: ['M-1'],
      }],
    },
    'packages/a/a.test.ts': 'export {}', 'packages/a/a.ts': 'export const a = 1;',
  });
  const receipt = (d: string, over: Readonly<Record<string, unknown>> = {}) => put(d, {
    '.siso/receipts/features/a.one.json': {
      schema: 'siso.feature-receipt/2', feature: 'a.one', verifier: 'node --test packages/a/a.test.ts',
      runs: [{ exit: 0, harnessOk: true, tests: 1 }, { exit: 0, harnessOk: true, tests: 1 }],
      inputs: inputsSha(d, ['packages/a/*.ts']), planted: { mutants: ['M-1'], killed: ['M-1'] }, ...over,
    },
  });
  const rows = (d: string) => { const v = featuresView(d); assert.ok(!isMissing(v)); return v; };

  test('GREEN: a current receipt is proven', (t) => {
    const d = makeTmp(t); fixture(d); receipt(d); const v = rows(d);
    assert.equal(v.proven, 1); assert.equal(v.rows[0]?.state, 'proven');
  });
  test('RED: no receipt is missing, with the command that fixes it', (t) => {
    const d = makeTmp(t); fixture(d); const r = rows(d).rows[0];
    assert.equal(r?.state, 'missing'); assert.match(r?.why ?? '', /siso-prove --only a\.one/);
  });
  test('RED: editing an input makes the receipt stale', (t) => {
    const d = makeTmp(t); fixture(d); receipt(d);
    writeFileSync(join(d, 'packages/a/a.ts'), 'export const a = 2;');
    assert.equal(rows(d).rows[0]?.state, 'stale');
  });
  test('RED: a surviving planted mutant or a receipt of another feature is not proven', (t) => {
    const d = makeTmp(t); fixture(d); receipt(d, { planted: { mutants: ['M-1'], killed: [] } });
    const r = rows(d).rows[0]; assert.equal(r?.state, 'invalid'); assert.match(r?.why ?? '', /not killed/);
    receipt(d, { feature: 'other' }); assert.equal(rows(d).rows[0]?.state, 'invalid');
  });
  test('an unreadable receipt is invalid and a receipt without a feature is an orphan', (t) => {
    const d = makeTmp(t); fixture(d); put(d, { '.siso/receipts/features/a.one.json': '{not json', '.siso/receipts/features/gone.json': {} });
    const v = rows(d); assert.equal(v.rows[0]?.state, 'invalid'); assert.deepEqual(v.orphanReceipts, ['gone.json']);
  });
  test('the old per-package feature shape (no version, no harm) is refused, never half-read', (t) => {
    const d = makeTmp(t); put(d, { 'feature-map.json': { features: [{ id: 'x', kind: 'tool', title: 't', verifier: 'v', inputs: [] }] } });
    const v = featuresView(d); assert.ok(isMissing(v)); assert.match(v.missing, /version: expected 2/);
  });
  test('labs-gen has no prover or receipt parser of its own', () => {
    for (const gone of ['src/prove.ts', 'src/receipts.ts', 'bin/siso-prove.ts']) assert.equal(existsSync(new URL(`../${gone}`, import.meta.url)), false, gone);
  });
});

describe('index.html: 5 sections, never a pass for missing input', () => {
  const full = (d: string) => put(d, {
    'layers.json': { order: ['core', 'shell'], packages: { 'packages/a': 'core' } },
    'packages/a/index.ts': "export const a = 1; export const route = app.get('/hi');",
    'STACK-DECISIONS.json': {
      dimensions: [{
        id: 'D04', name: 'Data',
        choices: [
          { pick: 'PG16 rollback', status: 'ADOPT', grade: 'MEASURED', falsifier: 'f' },
          { pick: 'PGlite', status: 'REJECT', grade: 'MEASURED', falsifier: 'f', evidence: 'e' },
        ],
      }],
    },
    'packages/radar/benchmarks.json': {
      receipts: {
        r1: {
          id: 'r1', claim: 'c', grade: 'MEASURED', provenance: 'p', machine: 'm', n: 5,
          multiplier: { x: 4029, metric: 'time' }, verdict: 'v',
        },
      },
    },
    'packages/radar/floors.json': {
      promotion: { separation: 'max(cand) < min(base)', exactP: 'p = 1/252' },
      bottlenecks: [{ id: 'b', bottleneck: 'db', physicalFloor: 'fsync', floorMs: 0.1, measuredMs: 0.2, measuredReceipt: 'r1' }],
    },
    'packages/radar/candidates.json': { candidates: [{ id: 'x', status: 'CANDIDATE', receipt: null }] },
    'ASSUMPTIONS.json': {
      assumptions: [
        { id: 'A1', claim: 'c', status: 'SURVIVED', grade: 'MEASURED', reviewBy: '2027-01-01', currentMeasured: 'm', next: 'n' },
        { id: 'A2', claim: 'old', status: 'SURVIVED', grade: 'MEASURED', reviewBy: '2026-01-01', currentMeasured: 'm', next: 'n' },
      ],
    },
    'GOD-QUESTIONS/registry/GQ-001.json': { id: 'GQ-001', title: 'Q one', question: 'q?', state: 'OPEN', review_due_at: '2027-01-01', falsifiers: ['x'] },
    'feature-map.json': {
      version: 2,
      features: [{
        id: 'f.one', module: 'a', kind: 'flow', title: 'F', harm: 1,
        paths: ['packages/a/*.ts'], verifier: 'node --test packages/a/index.ts', planted: [],
      }],
    },
  });
  const SECTIONS = ['sec-maturity', 'sec-benchmarks', 'sec-assumptions', 'sec-god-questions', 'sec-features'];
  test('GREEN: all five sections render with their data', (t) => {
    const d = makeTmp(t); full(d);
    const html = renderHtml(buildModel(d, TODAY));
    for (const id of SECTIONS) assert.match(html, new RegExp(`<section id="${id}">`));
    assert.match(html, /1 · 14-Dimension Maturity/);
    assert.match(html, /2 · Physical-Floor Measured Benchmarks/);
    assert.match(html, /3 · Assumption Battleground/);
    assert.match(html, /4 · God Questions Observatory/);
    assert.match(html, /5 · Feature &amp; Receipt Matrix/);
    assert.match(html, /<svg /);
    assert.match(html, /GQ-001/);
    assert.match(html, /EXPIRED/);
  });
  test('RED: an empty repo still renders all five sections, each saying "not provided"', (t) => {
    const d = makeTmp(t); put(d, { 'packages/a/index.ts': 'export {}' });
    const html = renderHtml(buildModel(d, TODAY));
    for (const id of SECTIONS) assert.match(html, new RegExp(`<section id="${id}">`));
    assert.equal((html.match(/not provided/g) ?? []).length, 5);
  });
  test('output is HTML-escaped', (t) => {
    const d = makeTmp(t); full(d);
    put(d, {
      'GOD-QUESTIONS/registry/GQ-002.json': {
        id: 'GQ-002', title: '<script>alert(1)</script>', question: 'q?', state: 'OPEN', review_due_at: '2027-01-01', falsifiers: [],
      },
    });
    const html = renderHtml(buildModel(d, TODAY));
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;alert/);
  });
  test('the page has no script tag and no external URL', (t) => {
    const d = makeTmp(t); full(d);
    const html = renderHtml(buildModel(d, TODAY));
    assert.doesNotMatch(html, /<script|<link |src=|https?:\/\/(?!www\.w3\.org)/);
  });
  test('deterministic: two builds with the same --today are byte-identical', (t) => {
    const d = makeTmp(t); full(d);
    const one = generate({ repo: d, outDir: join(d, '.out/a'), today: TODAY });
    generate({ repo: d, outDir: join(d, '.out/b'), today: TODAY });
    for (const f of one.files) assert.equal(readFileSync(join(d, '.out/a', f), 'utf8'), readFileSync(join(d, '.out/b', f), 'utf8'), f);
  });
});

describe('generate: on demand, never into docs/generated', () => {
  test('RED: --out docs/generated is refused with Fix: and See:, and nothing is written', (t) => {
    const d = makeTmp(t); put(d, { 'packages/a/index.ts': 'export {}' });
    const r = runTs(GEN, ['--repo', d, '--out', 'docs/generated', '--today', TODAY]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /refusing to write into docs\/generated/);
    assert.match(r.stderr, /Fix: .*\nSee: /);
    assert.equal(existsSync(join(d, 'docs/generated')), false);
  });
  test('GREEN: the default goes to .out/docs and writes the three files', (t) => {
    const d = makeTmp(t); put(d, { 'packages/a/index.ts': 'export {}' });
    const r = runTs(GEN, ['--repo', d, '--today', TODAY]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(join(d, '.out/docs')).toSorted(), ['ARCHITECTURE.mmd', 'MODEL.json', 'index.html']);
  });
  test('exit 2 on an unknown flag or a bad --today', (t) => {
    const d = makeTmp(t);
    assert.equal(runTs(GEN, ['--wat'], { cwd: d }).status, 2);
    assert.equal(runTs(GEN, ['--today', 'soon'], { cwd: d }).status, 2);
  });
  test('MODEL.json holds no absolute path and no timestamp', (t) => {
    const d = makeTmp(t); put(d, { 'packages/a/index.ts': 'export {}' });
    generate({ repo: d, outDir: join(d, '.out/docs'), today: TODAY });
    const j = readFileSync(join(d, '.out/docs/MODEL.json'), 'utf8');
    assert.equal(j.includes(d), false);
    assert.doesNotMatch(j, /\d{4}-\d{2}-\d{2}T/);
  });
});
