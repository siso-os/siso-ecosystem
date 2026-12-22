// A runner asked to run nothing must refuse, not report "no failure": 0, NaN, a fraction or a negative run count checks
// nothing, and a vacuous green is red (the idea of lust-lang's oracle_log.py, row ports-04).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reduce } from './demo-session-core.ts';
import { exhaustive } from './exhaustive.ts';
import { explore } from './explore.ts';
import { DEFAULT_SIM, simulateMany } from './simulate.ts';
import { forAll, gen } from './property.ts';
import { exploreGate, exploreReleases } from './release-ledger-dst.ts';
import { runChaosSweep } from './runner.ts';
import { hunt } from './swarm.ts';

const NOTHING = [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY];
const VACUOUS = /must be a positive whole number.*a vacuous green is red/;

test('forAll refuses a run count that runs nothing, and still fails a false property on one run', () => {
  for (const runs of NOTHING) assert.throws(() => forAll(gen.int(0, 9), () => false, { runs, seed: 1 }), VACUOUS, String(runs));
  assert.throws(() => forAll(gen.int(0, 9), () => false, { runs: 1, seed: 1 }), /property failed on seed 1/);
});

test('every seeded explorer refuses an empty budget', async () => {
  for (const n of NOTHING) {
    assert.throws(() => explore(n, 1, DEFAULT_SIM), VACUOUS, `explore ${n}`);
    assert.throws(() => exploreGate(1, n), VACUOUS, `exploreGate ${n}`);
    await assert.rejects(exploreReleases(1, n), VACUOUS, `exploreReleases ${n}`);
    assert.throws(() => simulateMany(n, 1), VACUOUS, `simulateMany ${n}`);
    assert.throws(() => hunt(n, 1, 'fixed'), VACUOUS, `hunt ${n}`);
    assert.throws(() => exhaustive(reduce, { depth: n, oracle: 'model' }), VACUOUS, `exhaustive depth ${n}`);
  }
  assert.throws(() => exhaustive(reduce, { depth: 2, oracle: 'model', alphabet: [] }), /no actions.*a vacuous green is red/);
});

test('runChaosSweep refuses a sweep with no seeds', () => {
  assert.throws(() => runChaosSweep({ seeds: [], step: () => 0, invariant: () => true }), /no seeds.*a vacuous green is red/);
  assert.equal(runChaosSweep({ seeds: [1n], step: () => 0, invariant: () => true }).runs, 1);
});
