import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { featureProven, parseFeatureMap, parseInvariants, parseReceipt, runsTest } from './feature-map.ts';
import type { Feature, Receipt } from './feature-map.ts';

const root = (p: string): string => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const feature = (over: Record<string, unknown> = {}) => ({
  id: 'show.go-live', module: 'show', kind: 'flow', title: 'Go live', harm: 2, paths: ['src/show.ts'], verifier: 'node --test x.test.ts', planted: ['M-1'], ...over,
});
const H = 'a'.repeat(64);
const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  schema: 'siso.feature-receipt/2', feature: 'show.go-live', verifier: 'node --test x.test.ts',
  runs: [{ exit: 0, harnessOk: true, tests: 3 }, { exit: 0, harnessOk: true, tests: 3 }], inputs: { files: 1, sha256: H },
  planted: { mutants: ['M-1'], killed: ['M-1'] }, ...over,
});

describe('feature-map v2: the one schema', () => {
  it('parses a v2 feature and has no stored proven field', () => {
    const r = parseFeatureMap({ version: 2, features: [feature()] });
    assert.ok(r.ok, r.ok ? '' : r.error);
    assert.deepEqual(r.value.features[0]?.paths, ['src/show.ts', 'x.test.ts']);
    assert.equal('proven' in (r.value.features[0] ?? {}), false);
  });
  it('refuses each retired shape: v1 proven/evidence, kit features{}, truth-score flows[]', () => {
    const v1 = parseFeatureMap({ version: 2, features: [feature({ proven: true, evidence: 'x' })] });
    assert.match(v1.ok ? '' : v1.error, /unknown field proven, evidence/);
    assert.equal(parseFeatureMap({ version: 1, features: [] }).ok, false);
    assert.equal(parseFeatureMap({ version: 2, features: { example: { owner: 'x', paths: [] } } }).ok, false);
    assert.equal(parseFeatureMap({ version: 2, flows: [{ id: 'a.b', proven: true, provenAt: '2026-12-01' }] }).ok, false);
  });
  it('refuses duplicate ids, bad kinds, blank verifiers, empty paths and a missing harm', () => {
    for (const bad of [[feature(), feature()], [feature({ kind: 'page' })], [feature({ verifier: ' ' })], [feature({ paths: [] })], [feature({ harm: 4 })]]) {
      assert.equal(parseFeatureMap({ version: 2, features: bad }).ok, false, JSON.stringify(bad));
    }
  });
  it('proven is derived: stale hash, one run, a red run or a surviving planted mutant each un-prove it', () => {
    const parsed = parseFeatureMap({ version: 2, features: [feature()] });
    const f: Feature | undefined = parsed.ok ? parsed.value.features[0] : undefined;
    assert.ok(f);
    assert.equal(featureProven(f, receipt(), H).proven, true);
    assert.equal(featureProven(f, null, H).proven, false);
    assert.match(featureProven(f, receipt(), 'b'.repeat(64)).why, /stale/);
    assert.equal(featureProven(f, receipt({ runs: [{ exit: 0, harnessOk: true, tests: 1 }] }), H).proven, false);
    assert.equal(featureProven(f, receipt({ runs: [{ exit: 0, harnessOk: true, tests: 1 }, { exit: 0, harnessOk: false, tests: 1 }] }), H).proven, false);
    assert.match(featureProven(f, receipt({ planted: { mutants: ['M-1'], killed: [] } }), H).why, /not killed: M-1/);
    assert.match(featureProven({ ...f, planted: [] }, receipt(), H).why, /no planted red/);
  });
  it('receipts and invariants parse by the same schema; the kit template "rule" row is refused', () => {
    assert.ok(parseReceipt(receipt()).ok);
    assert.equal(parseReceipt({ ...receipt(), schema: 'siso.feature-receipt/1' }).ok, false);
    const inv = { id: 'money.integer-cents', module: 'contract', statement: 's', harm: 3, door: { kind: 'contract', ref: 'ADR 20' } };
    assert.ok(parseInvariants({ invariants: [inv] }).ok);
    const kit = parseInvariants({ invariants: [{ id: 'inv.one', rule: 'x', gate: 'g', incident: 'i', reviewBy: '2027-01-01' }] });
    assert.match(kit.ok ? '' : kit.error, /statement: required/);
    assert.equal(parseInvariants({ invariants: [{ ...inv, door: { kind: 'vibes', ref: 'x' } }] }).ok, false);
  });
  it('the schema file and this parser require the same fields', () => {
    const schema = JSON.parse(root('feature-map.schema.json')) as { properties: { version: { const: number } }; $defs: Record<string, { required: string[] }> };
    assert.equal(schema.properties.version.const, 2);
    assert.deepEqual(schema.$defs['feature']?.required.toSorted(), ['harm', 'id', 'kind', 'module', 'paths', 'planted', 'title', 'verifier']);
    assert.deepEqual(schema.$defs['invariant']?.required.toSorted(), ['door', 'harm', 'id', 'module', 'statement']);
    assert.deepEqual(schema.$defs['receipt']?.required.toSorted(), ['feature', 'inputs', 'planted', 'runs', 'schema', 'verifier']);
  });
  it('the repo feature-map.json and INVARIANTS.json parse', () => {
    const fm = parseFeatureMap(JSON.parse(root('feature-map.json')));
    assert.ok(fm.ok, fm.ok ? '' : fm.error);
    assert.ok(fm.value.features.length >= 7);
    const inv = parseInvariants(JSON.parse(root('INVARIANTS.json')));
    assert.ok(inv.ok, inv.ok ? '' : inv.error);
  });
});

test('a verifier runs a mistake\'s test when it is the same command, or only files of its own', () => {
  const verifier = 'node --test src/a.test.ts test/b.test.ts';
  for (const own of [verifier, 'node --test src/a.test.ts', 'node --test test/b.test.ts', 'node --test test/b.test.ts src/a.test.ts']) {
    assert.equal(runsTest(verifier, own), true, own);
  }
  for (const other of ['node --test test/c.test.ts', 'node --test src/a.test.ts test/c.test.ts', 'node --test', 'npm test', '', undefined, 7, null]) {
    assert.equal(runsTest(verifier, other), false, String(other));
  }
  assert.equal(runsTest('npm run e2e', 'npm run e2e'), true, 'a command of another kind is only itself');
  assert.equal(runsTest('npm run e2e', 'node --test src/a.test.ts'), false);
  assert.equal(runsTest('npm run e2e', 'npm run unit'), false, 'two commands without test files share nothing');
});
