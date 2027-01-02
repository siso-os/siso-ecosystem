// The router -> worker -> gate loop: what siso-next-work emits, a worker submits verbatim as item.json,
// and siso-curator-gate must read and accept.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../../../contract/contract.api.ts';
import { isObj } from '../lib/util.ts';

const ROUTER = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-next-work.ts');
const GATE = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-curator-gate.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-roundtrip-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const T = 'tree-rt';
const put = (file: string, data: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); };
const IMPORT = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";

type Mut = { id: string; search: string; replace: string };
type Fixture = { name: string; src: string; code: string; test: string; kill: string; muts: Mut[] };
// Two generic fixtures, nothing product-specific: a web app's route helpers and a library's string helpers. M-2 survives the first test file.
const FIXTURES: Fixture[] = [
  { name: 'web-app', src: 'src/server/routes',
    code: 'export const isPort = (n: number): boolean => n >= 1 && n <= 65535;\n'
      + 'export const pageOf = (i: number, size: number): number => Math.floor(i / size);\n'
      + "export const isAdminPath = (p: string): boolean => p.startsWith('/admin/');\n",
    test: "import { isAdminPath, isPort, pageOf } from './routes.ts';\n\ntest('port floor', () => { assert.equal(isPort(0), false); });\n"
      + "test('page', () => { assert.equal(pageOf(5, 10), 0); });\ntest('admin', () => { assert.equal(isAdminPath('/admin'), false); });\n",
    kill: "test('port ceiling', () => { assert.equal(isPort(65535), true); });\n",
    muts: [{ id: 'M-1', search: 'n >= 1', replace: 'n >= 0' }, { id: 'M-2', search: 'n <= 65535', replace: 'n < 65535' },
      { id: 'M-3', search: '/admin/', replace: '/admin' }] },
  { name: 'library', src: 'src/slug',
    code: 'export const clampLen = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);\n'
      + 'export const isBlank = (s: string): boolean => s.trim().length === 0;\nexport const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));\n',
    test: "import { clampLen, isBlank, pad2 } from './slug.ts';\n\ntest('clamp', () => { assert.equal(clampLen('abcdef', 3), 'abc'); });\n"
      + "test('blank', () => { assert.equal(isBlank('  '), true); });\ntest('pad', () => { assert.equal(pad2(5), '05'); });\n",
    kill: "test('pad boundary', () => { assert.equal(pad2(10), '10'); });\n",
    muts: [{ id: 'M-1', search: 's.slice(0, max)', replace: 's.slice(0, max + 1)' }, { id: 'M-2', search: 'n < 10', replace: 'n < 11' },
      { id: 'M-3', search: 's.trim().length', replace: 's.length' }] },
];

function tree(f: Fixture, root: string): void {
  const file = `${f.src}.ts`, test = `${f.src}.test.ts`;
  put(join(root, '.siso/gate.json'), JSON.stringify({
    protected: ['.siso/**', 'INVARIANTS.json', 'mutants.json', 'shipped.json'], check: 'node --test --test-reporter=tap "src/**/*.test.ts"',
    testGlob: 'src/**/*.test.ts', registries: [{ file: 'INVARIANTS.json', key: 'invariants' }], soloK: 3, slowK: 2,
  }));
  put(join(root, 'shipped.json'), JSON.stringify({ entries: [file], raw: [] }));
  put(join(root, file), f.code);
  put(join(root, test), IMPORT + f.test);
  const inv = { id: 'rt.rules', module: 'rt', statement: 's', harm: 2, door: { kind: 'contract', ref: 'fixture' } };
  put(join(root, 'INVARIANTS.json'), JSON.stringify({ invariants: [inv] }));
  const mut = (m: Mut) => ({ ...m, invariant: inv.id, file, test: `node --test ${test}`, tier: 'unit' });
  put(join(root, 'mutants.json'), JSON.stringify({ mutants: f.muts.map(mut) }));
}

/** The receipts of a green tree whose only open work is the mutant the tests let survive. */
function receipts(f: Fixture, dir: string): void {
  const steps = [{ name: 'test', ok: true, ms: 900 }];
  const row = (m: Mut) => ({ id: m.id, invariant: 'rt.rules', file: `${f.src}.ts`, status: m.id === 'M-2' ? 'SURVIVED' : 'KILLED', tier: 'unit' });
  const all: Record<string, unknown> = {
    'check.json': { tree: T, runs: [1, 2, 3].map(() => ({ exit: 0, steps })) }, 'pass-k.json': { tree: T, ok: true, runs: 3, quarantine: [] },
    'audit.json': { tree: T, tier: 'T3', hard: 0, soft: 0, findings: [], ratchet: { regressions: [] } }, 'every-test-runs.json': { tree: T, orphans: [] },
    'mutants-ledger.json': { tree: T, K: ['M-1', 'M-3'], error: [], mutants: f.muts.map(row) },
    'seeds.json': { tree: T, schema: 'bedrock.seeds/1', freshRuns: 2000, failures: 0, failing: [] },
  };
  for (const [name, data] of Object.entries(all)) put(join(dir, name), `${JSON.stringify(data)}\n`);
}

describe('router -> worker -> curator gate', { concurrency: true }, () => {
  for (const f of FIXTURES) {
    it(`${f.name}: the routed kill-mutant item, submitted verbatim, is read and ACCEPTED by the gate`, () => {
      const root = join(tmp, f.name), base = join(root, 'base'), head = join(root, 'head'), rec = join(root, 'receipts');
      tree(f, base);
      receipts(f, rec);
      const route = [ROUTER, '--repo', base, '--receipts', rec, '--tree', T, '--now', '2026-12-09T10:00:00Z', '--json'];
      const routed = spawnSync(process.execPath, route, { encoding: 'utf8' });
      assert.equal(routed.status, 0, routed.stderr);
      const out = parseJson(routed.stdout);
      assert.ok(isObj(out) && out['schema'] === 'siso.next-work/1');
      const queue = out['queue'];
      assert.ok(Array.isArray(queue) && queue.length === 1, 'expected exactly one routed item');
      const item: unknown = queue[0];
      assert.ok(isObj(item));
      assert.equal(item['id'], 'R3:kill-mutant:M-2');
      cpSync(base, head, { recursive: true });
      writeFileSync(join(head, `${f.src}.test.ts`), IMPORT + f.test + f.kill);
      put(join(root, 'item.json'), JSON.stringify(item));
      const args = [GATE, '--base', base, '--head', head, '--item', join(root, 'item.json'), '--json'];
      const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
      assert.equal(r.status, 0, `gate refused the router's item: ${r.stderr}${r.stdout}`);
      const verdict = parseJson(r.stdout);
      assert.ok(isObj(verdict) && verdict['verdict'] === 'ACCEPT');
      assert.equal(verdict['item'], item['id']);
      const state = verdict['state'];
      assert.ok(isObj(state) && isObj(state['b']) && isObj(state['h']));
      assert.deepEqual(state['b']['K'], ['M-1', 'M-3']);
      assert.deepEqual(state['h']['K'], ['M-1', 'M-2', 'M-3']);
      assert.equal(item['moves'], 'K');
      assert.equal(item['target'], 'M-2', 'without a target the gate would accept any new kill');
      assert.deepEqual(item['accept'], { moves: 'K' });
    });
  }
});
