// Proves every one of the 100 signals is real: on the clean fixture all 100 apply and score 1 (so 95+ / A+ is
// reachable), and for each signal one planted defect lowers that signal. Applying a layer's plants lowers the layer.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { PLANTS_A } from '../fixtures/plants-a.ts';
import { PLANTS_B } from '../fixtures/plants-b.ts';
import { PLANTS_C } from '../fixtures/plants-c.ts';
import { chain, cleanFiles, removeRepo, signReceipts, writeRepo } from '../fixtures/repo.ts';
import type { Files, Plant } from '../fixtures/repo.ts';
import { DEFAULT_FRONT_DOORS, factsFrom, makeFile } from '../kit/index.ts';
import type { Facts, GradeConfig, GradeReport, Signal } from '../kit/index.ts';
import { SIGNALS, gradeRepo } from './index.ts';
import { LAYER5 } from './layer5-sim.ts';
import { LAYER6 } from './layer6-proof.ts';
import { LAYER7 } from './layer7-vault.ts';

const PLANTS: Readonly<Record<string, Plant>> = { ...PLANTS_A, ...PLANTS_B, ...PLANTS_C };

function grade(files: Files): GradeReport {
  const root = writeRepo(files);
  try {
    return gradeRepo(root);
  } finally {
    removeRepo(root);
  }
}

describe('the signal registry', () => {
  test('has exactly 100 signals: 14, 15, 14, 15, 14, 14, 14 across layers 1..7', () => {
    assert.equal(SIGNALS.length, 100);
    const perLayer = [1, 2, 3, 4, 5, 6, 7].map((l) => SIGNALS.filter((s) => s.layer === l).length);
    assert.deepEqual(perLayer, [14, 15, 14, 15, 14, 14, 14]);
  });

  test('ids and keys are unique, ids match their layer, and every signal says what it wants and how to fix it', () => {
    assert.equal(new Set(SIGNALS.map((s) => s.id)).size, 100);
    assert.equal(new Set(SIGNALS.map((s) => s.key)).size, 100);
    for (const s of SIGNALS) {
      assert.match(s.id, new RegExp(`^L${s.layer}\\.\\d{2}$`));
      assert.ok(s.title.length > 5 && s.target.length > 0 && s.fix.length > 10, s.id);
    }
  });

  test('every signal has exactly one plant', () => {
    assert.deepEqual(Object.keys(PLANTS).toSorted(), SIGNALS.map((s) => s.id).toSorted());
  });
});

describe('the clean fixture', () => {
  let clean: GradeReport | null = null;
  before(() => {
    clean = grade(cleanFiles());
  });

  test('scores 95+ with an A/A+ and no ceiling', () => {
    assert.ok(clean !== null);
    assert.ok(clean.overall >= 95, `overall ${clean.overall}`);
    assert.match(clean.grade, /^A\+?$/);
    assert.deepEqual(clean.caps, []);
  });

  test('applies all 100 signals and each scores 1', () => {
    assert.ok(clean !== null);
    const off = clean.signals.filter((s) => !s.applicable || s.score < 1).map((s) => `${s.id} ${s.value}`);
    assert.deepEqual(off, []);
    assert.equal(clean.overall, 100);
    assert.equal(clean.grade, 'A+');
  });
});

describe('one planted defect per signal lowers that signal', () => {
  const base = cleanFiles();
  for (const s of SIGNALS) {
    test(`${s.id} ${s.key}`, () => {
      const plant = PLANTS[s.id];
      assert.ok(plant !== undefined, `no plant for ${s.id}`);
      const r = grade(plant(base));
      const got = r.signals.find((x) => x.id === s.id);
      assert.ok(got !== undefined);
      assert.equal(got.applicable, true, `${s.id} stopped applying: ${got.value}`);
      assert.ok(got.score < 1, `${s.id} did not fire: ${got.value}`);
      assert.ok(r.raw < 100, `${s.id}: raw score did not drop`);
    });
  }
});

describe('L6.11 reads the concurrency group each trunk commit gets', () => {
  const base = cleanFiles();
  const job = 'jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';
  const score = (workflow: string): number => {
    const got = grade({ ...base, '.github/workflows/ci.yml': workflow }).signals.find((x) => x.id === 'L6.11');
    assert.ok(got !== undefined);
    return got.score;
  };
  test('a group per commit passes in block, flow and string form; a pull-request-only workflow may share its ref', () => {
    assert.equal(LAYER6.find((s) => s.id === 'L6.11')?.layer, 6, 'L6.11 is a layer-6 proof signal');
    const perCommit = [
      'concurrency:\n  cancel-in-progress: false\n  group: ci-${{ github.event.pull_request.number || github.sha }}\n',
      'concurrency: { group: "ci-${{ github.sha }}", cancel-in-progress: false }\n',
      'concurrency: ci-${{ github.run_id }}\n',
    ];
    for (const c of perCommit) assert.equal(score('name: ci\non: [push, pull_request]\n' + c + job), 1, c);
    assert.equal(score('name: ci\non:\n  pull_request:\nconcurrency:\n  group: ci-${{ github.ref }}\n' + job), 1);
  });
  test('a ref-wide group on push, cancel-in-progress: true, or no concurrency key fails', () => {
    const bad = [
      'concurrency:\n  group: ci-${{ github.ref }}\n  cancel-in-progress: false\n',
      'concurrency: ci-${{ github.workflow }}-${{ github.ref }}\n',
      'concurrency:\n  group: ci-${{ github.sha }}\n  cancel-in-progress: true\n',
      '',
    ];
    for (const c of bad) assert.ok(score('name: ci\non:\n  push:\n    branches: [main]\n' + c + job) < 1, c);
  });
});

describe('each layer fires on its own plants', () => {
  const base = cleanFiles();
  const roots: string[] = [];
  after(() => {
    for (const r of roots) removeRepo(r);
  });
  for (const layer of [1, 2, 3, 4, 5, 6, 7]) {
    test(`layer ${layer} drops below 100 when four of its plants are applied`, () => {
      const plants = SIGNALS.filter((s) => s.layer === layer).map((s) => PLANTS[s.id]).filter((p): p is Plant => p !== undefined);
      const root = writeRepo(chain(...plants.slice(0, 4))(base));
      roots.push(root);
      const r = gradeRepo(root);
      const mine = r.layers.find((l) => l.layer === layer);
      assert.ok(mine !== undefined);
      assert.ok(mine.score < 100, `layer ${layer} stayed at ${mine.score}`);
      assert.ok(r.overall < 100);
    });
  }
});

describe('layer 6 matches structure, not bait', () => {
  const config: GradeConfig = { exclude: [], liveHosts: [], sliceRoots: ['packages'], sliceBudgetLoc: 12_000, frontDoors: DEFAULT_FRONT_DOORS };
  const facts = (files: Readonly<Record<string, string>>): Facts =>
    factsFrom('/repo', Object.entries(files).map(([rel, text]) => makeFile(rel, text)), config, null);
  const run = (id: string, files: Readonly<Record<string, string>>): { score: number; value: string } => {
    const s = LAYER6.find((x) => x.id === id);
    assert.ok(s !== undefined, id);
    const o = s.run(facts(files));
    return { score: o.score, value: o.value };
  };
  const wf = '.github/workflows/ci.yml';
  const yml = (step: string): string => 'on: [pull_request]\njobs:\n  t:\n    steps:\n      - run: ' + step + '\n';
  const sql = { 'db/migrations/0001_init.sql': 'CREATE TABLE t (id bigint);\n' };

  test('L6.04: fetch( to a non-loopback host, or a loopback URL never fetched, is not real I/O', () => {
    const t = (body: string): number => run('L6.04', { 'packages/a/test/h.test.ts': body }).score;
    assert.equal(t("test('x', async () => { await fetch('https://example.com/'); });\n"), 0);
    assert.equal(t("const base = 'http://127.0.0.1:8080';\ntest('x', () => { assert.ok(base); });\n"), 0);
    assert.equal(t("test('x', async () => { await fetch('http://127.0.0.1:8080/'); });\n"), 1);
  });

  test('L6.01: no mutation receipt is reported as missing, never as unsigned or stale', () => {
    const r = run('L6.01', { 'packages/a/test/x.test.ts': "test('x', () => {});\n" });
    assert.deepEqual(r, { score: 0, value: 'no mutation receipt (0 mutant test files)' });
    assert.doesNotMatch(r.value, /unsigned or stale/);
    assert.deepEqual(run('L6.01', { 'receipts/mutation-receipt.json': '{"mutationScore": 95}\n' }),
      { score: 0, value: '1 mutation receipt(s) unsigned or stale: no credit' });
  });

  test('L6.12: detail names affected-graph checks; an inline # comment is stripped, the command before it kept', () => {
    assert.deepEqual(run('L6.12', { [wf]: yml('npx nx affected -t test # run only what changed') }), { score: 1, value: '1/1 affected-graph checks' });
    assert.deepEqual(run('L6.12', { [wf]: yml('npm test # nx affected someday') }), { score: 0, value: '0/1 affected-graph checks' });
  });

  test('L6.13: migration alone, duplicate alone, or a # comment line never credit a migration guard', () => {
    assert.equal(run('L6.13', { ...sql, [wf]: yml('node ops/check-migration.ts') }).score, 0);
    assert.equal(run('L6.13', { ...sql, [wf]: yml('node ops/check.ts --fail-on duplicate') }).score, 0);
    assert.equal(run('L6.13', { ...sql, [wf]: '# migration collision guard\n' + yml('npm test') }).score, 0);
    assert.equal(run('L6.13', { ...sql, [wf]: yml('node ops/check-migration.ts --fail-on duplicate # collision') }).score, 1);
  });
});

describe('layers 5 and 7 match calls, and L6.01 hashes disk inputs as UTF-8 text', () => {
  const config: GradeConfig = { exclude: [], liveHosts: [], sliceRoots: ['packages'], sliceBudgetLoc: 12_000, frontDoors: DEFAULT_FRONT_DOORS };
  const facts = (files: Readonly<Record<string, string>>): Facts =>
    factsFrom('/repo', Object.entries(files).map(([rel, text]) => makeFile(rel, text)), config, null);
  const outcome = (layer: readonly Signal[], id: string, f: Facts): { score: number; value: string } => {
    const s = layer.find((x) => x.id === id);
    assert.ok(s !== undefined, id);
    const o = s.run(f);
    return { score: o.score, value: o.value };
  };

  test('L5.03: fc.assert( with no fast-check import is a property test; neither is not', () => {
    const t = (body: string): number => outcome(LAYER5, 'L5.03', facts({ 'packages/a/test/p.test.ts': body })).score;
    assert.equal(t("test('x', () => { fc.assert(prop); });\n"), 1);
    assert.equal(t("import fc from 'fast-check';\ntest('x', () => { use(fc); });\n"), 1);
    assert.equal(t("test('x', () => { use('fast-check'); });\n"), 0);
  });

  test('L7.10 detail counts formula guards', () => {
    const writer = "export const type = 'text/csv';\n";
    assert.deepEqual(outcome(LAYER7, 'L7.10', facts({ 'packages/a/csv.ts': writer + 'export const g = guardFormula(c);\n' })),
      { score: 1, value: '1/1 formula guards' });
    assert.deepEqual(outcome(LAYER7, 'L7.10', facts({ 'packages/a/csv.ts': writer + "export const g = 'formula';\n" })),
      { score: 0, value: '0/1 formula guards' });
  });

  test('L6.01 reads an input the walk skipped from disk as UTF-8 text (an invalid byte decodes to U+FFFD)', () => {
    const files = signReceipts({
      'receipts/mutation-receipt.json': JSON.stringify({ mutationScore: 95, inputs: ['data/blob.txt'] }),
      'data/blob.txt': '�',
    });
    const root = writeRepo(files);
    try {
      writeFileSync(join(root, 'data/blob.txt'), Buffer.from([0xff]));
      const loaded = Object.entries(files).filter(([rel]) => rel !== 'data/blob.txt').map(([rel, text]) => makeFile(rel, text));
      assert.deepEqual(outcome(LAYER6, 'L6.01', factsFrom(root, loaded, config, null)), { score: 1, value: 'kill score 95%' });
    } finally {
      removeRepo(root);
    }
  });
});
