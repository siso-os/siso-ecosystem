import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inputsSha } from '../../scar-promote/flywheel/lib/util.ts';
import { treeFresh, worldFresh } from '../lib/fresh.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-truth-score.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-truth-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const NOW = '2026-12-09T10:00:00Z';
const SRC = 'export const m = 1;\n';
let n = 0;
function repo(receipts: Record<string, unknown> = {}): string {
  const r = join(tmp, `r${n++}`);
  const put = (p: string, d: unknown): void => { mkdirSync(dirname(join(r, p)), { recursive: true }); writeFileSync(join(r, p), typeof d === 'string' ? d : JSON.stringify(d)); };
  put('src/m.ts', SRC);
  put('feature-map.json', { version: 2, features: [{ id: 'm.f', module: 'm', kind: 'flow', title: 't', harm: 2, paths: ['src/*.ts'], verifier: 'v', planted: ['M-1'] }] });
  put('.siso/receipts/features/m.f.json', { schema: 'siso.feature-receipt/2', feature: 'm.f', verifier: 'v', runs: [{ exit: 0, harnessOk: true, tests: 1 }, { exit: 0, harnessOk: true, tests: 1 }], inputs: inputsSha(r, ['src/*.ts']), planted: { mutants: ['M-1'], killed: ['M-1'] } });
  const all: Record<string, unknown> = {
    'pass-k.json': { tree: 'T1', runs: [1, 2, 3].map(() => ({ pass: true, harness: { ok: true, counts: { pass: 9, skipped: 0 } } })) },
    'mutants-ledger.json': { tree: 'T1', generatedAt: '2020-01-01T00:00:00Z', mutants: [{ id: 'M-1', status: 'KILLED', tier: 'unit' }, { id: 'M-2', status: 'KILLED', tier: 'fake' }, { id: 'M-3', status: 'SURVIVED' }] },
    'seeds.json': { tree: 'T1', freshRuns: 2000, failures: 0, failing: [] },
    'audit.json': { tree: 'T1', tier: 'T3', hard: 0, soft: 2, counts: { 'long-fn': 2 } },
    ...receipts,
  };
  for (const [name, d] of Object.entries(all)) if (d !== null) put(`.siso/receipts/${name}`, d);
  return r;
}
/** The slice of the truth-score JSON these tests read. */
interface Score {
  E: { passed: number }; F: { freshRuns: number }; V: unknown; tier: string;
  K: { killed: string[]; fakeKilled: string[]; survived: string[]; stale: string[]; equivalent: string[] };
  P: { proven: string[]; unproven: { why: string }[] };
  facts: { name: string; state: string; kind: string }[];
}
const score = (r: string, ...a: string[]) => {
  const p = spawnSync(process.execPath, [CLI, '--repo', r, '--tree', 'T1', '--now', NOW, '--json', ...a], { encoding: 'utf8' });
  return { status: p.status, out: p.stdout, v: JSON.parse(p.stdout || '{}') as Score };
};

describe('siso-truth-score: an honest event vector, never a scalar', () => {
  it('prints { E, K, P, F, V, tier } and no score, grade, weight or letter', () => {
    const r = score(repo());
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(Object.keys(r.v).filter((k) => /^[EKPFV]$|^tier$/.test(k)).toSorted(), ['E', 'F', 'K', 'P', 'V', 'tier']);
    assert.doesNotMatch(r.out, /"(score|grade|weights?|letter|points|killRate)"/);
    assert.deepEqual(r.v['K'].killed, ['M-1']);
    assert.deepEqual(r.v['K'].fakeKilled, ['M-2'], 'a fake-tier kill is shown but is not in K');
    assert.deepEqual(r.v['P'].proven, ['m.f']);
    assert.equal(r.v['E'].passed, 9);
    assert.deepEqual(r.v['V'], { hard: 0, soft: 2, counts: { 'long-fn': 2 } });
  });
  it('a K loss cannot hide behind other gains: each coordinate is reported on its own', () => {
    const lost = score(repo({ 'mutants-ledger.json': { tree: 'T1', mutants: [{ id: 'M-1', status: 'SURVIVED' }] }, 'seeds.json': { tree: 'T1', freshRuns: 100_000, failures: 0, failing: [] } }));
    assert.deepEqual(lost.v['K'].killed, []);
    assert.deepEqual(lost.v['K'].survived, ['M-1']);
    assert.equal(lost.v['F'].freshRuns, 100_000);
  });
  it('tree facts are fresh by hash only: a 2020 receipt on this tree is fresh, a fresh-dated one on another tree is stale', () => {
    const r = score(repo({ 'seeds.json': { tree: 'T0', generatedAt: NOW, freshRuns: 1, failures: 0, failing: [] } }));
    assert.equal(r.status, 1);
    assert.deepEqual(r.v['facts'].filter((f: { state: string }) => f.state !== 'fresh').map((f: { name: string }) => f.name), ['seeds.json']);
    assert.equal(r.v['F'], null, 'a stale fact contributes nothing');
    assert.equal(treeFresh({ tree: 'T1', generatedAt: '2020-01-01' }, 'T1'), 'fresh');
    assert.equal(treeFresh({ generatedAt: NOW }, 'T1'), 'invalid');
    assert.equal(treeFresh(undefined, 'T1'), 'missing');
  });
  it('a feature receipt goes stale when its inputs hash moves, not when it ages', () => {
    const r = repo();
    writeFileSync(join(r, 'src/m.ts'), 'export const m = 2;\n');
    const s = score(r);
    assert.equal(s.status, 1);
    assert.match(s.v['P'].unproven[0]?.why ?? '', /stale/);
  });
  it('a feature with no receipt is missing its proof, never fresh', () => {
    const s = score(repo({ 'features/m.f.json': '' }));
    assert.equal(s.status, 1);
    assert.deepEqual(s.v['facts'].filter((f) => f.state !== 'fresh').map((f) => `${f.name} ${f.state}`), ['feature-map.json missing']);
  });
  it('world facts are fresh by date: a benchmark past its ttl is stale', () => {
    const r = score(repo({ 'radar.json': { candidates: [{ id: 'old', measuredAt: '2026-01-01T00:00:00Z', ttlDays: 30 }, { id: 'new', measuredAt: '2026-12-01T00:00:00Z', ttlDays: 30 }] } }));
    const world = r.v['facts'].filter((f: { kind: string }) => f.kind === 'world');
    assert.deepEqual(world, [{ name: 'radar:old', kind: 'world', state: 'stale' }, { name: 'radar:new', kind: 'world', state: 'fresh' }]);
    assert.equal(worldFresh({ measuredAt: '2027-01-01T00:00:00Z', ttlDays: 1 }, Date.parse(NOW)), 'invalid', 'a future measurement is not a fact');
  });
  it('an EQUIVALENT row whose target file changed is re-scored STALE', () => {
    const hash = createHash('sha256').update('old bytes').digest('hex');
    const r = score(repo({ 'mutants-ledger.json': { tree: 'T1', mutants: [{ id: 'E-1', status: 'EQUIVALENT', file: 'src/m.ts', equivalenceTest: 'node --test x', targetHash: hash }] } }));
    assert.deepEqual(r.v['K'].stale, ['E-1']);
    assert.deepEqual(r.v['K'].equivalent, []);
  });
  it('--tree is required (exit 2): age is never a stand-in for a hash', () => {
    assert.equal(spawnSync(process.execPath, [CLI, '--repo', repo()], { encoding: 'utf8' }).status, 2);
  });
});
