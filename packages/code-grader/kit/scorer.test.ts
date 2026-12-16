// The scoring math on synthetic signals: layer means, n/a exclusion, gains, ceilings and the letter scale.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { canonicalJson, factsFrom, letter, makeFile, scoreFacts } from './index.ts';
import type { Facts, LayerId, Outcome, Signal } from './index.ts';

const CONFIG = { exclude: [], liveHosts: [], sliceRoots: ['packages'], sliceBudgetLoc: 100, frontDoors: ['index.ts'] };

function fixed(layer: LayerId, n: number, score: number, applicable = true): Signal {
  const o: Outcome = { score, value: `${score}`, applicable, count: score < 1 ? 1 : 0, hits: score < 1 ? [{ file: `f${n}.ts`, line: n }] : [] };
  return { id: `L${layer}.${String(n).padStart(2, '0')}`, key: `k${layer}-${n}`, layer, title: `t${n}`, target: 'x', fix: 'do the thing', run: () => o };
}

/** A repo holding one file and a LOCK.sha256 that verifies it (so no ceiling applies), or nothing at all. */
function repoFacts(locked: boolean): { readonly f: Facts; readonly done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'grade100-unit-'));
  writeFileSync(join(root, 'a.txt'), 'x');
  const lock = makeFile('LOCK.sha256', `${createHash('sha256').update('x').digest('hex')}  a.txt\n`);
  return { f: factsFrom(root, locked ? [lock] : [], CONFIG, null), done: () => { rmSync(root, { recursive: true, force: true }); } };
}

describe('scoreFacts', () => {
  test('letter grades follow the published scale', () => {
    const cases: readonly (readonly [number, string])[] = [[100, 'A+'], [97, 'A+'], [96.99, 'A'], [93, 'A'], [90, 'A-'], [87, 'B+'], [83, 'B'], [80, 'B-'],
      [79.99, 'C'], [70, 'C'], [60, 'D'], [59.99, 'F'], [0, 'F']];
    for (const [score, g] of cases) assert.equal(letter(score), g, String(score));
  });

  test('layers average their applicable signals; n/a signals and empty layers do not count', () => {
    const { f, done } = repoFacts(true);
    try {
      const r = scoreFacts(f, [fixed(1, 1, 1), fixed(1, 2, 0.5), fixed(1, 3, 0, false), fixed(2, 1, 1)]);
      assert.deepEqual(r.layers.slice(0, 2).map((l) => l.score), [75, 100]);
      assert.equal(r.raw, 87.5);
      assert.equal(r.overall, 87.5);
      assert.equal(r.grade, 'B+');
      assert.equal(r.signals.find((s) => s.id === 'L1.02')?.gain, 12.5);
      assert.equal(r.signals.find((s) => s.id === 'L1.03')?.gain, 0);
      assert.equal(r.topFixes[0]?.id, 'L1.02');
    } finally {
      done();
    }
  });

  test('a lock-less repo is capped at 79 by the lock ceiling, which shows up as the top fix', () => {
    const { f, done } = repoFacts(false);
    try {
      const r = scoreFacts(f, [fixed(1, 1, 1)]);
      assert.equal(r.raw, 100);
      assert.equal(r.overall, 79);
      assert.equal(r.grade, 'C');
      assert.deepEqual(r.topFixes.map((x) => [x.id, x.gain]), [['cap:lock-integrity', 21]]);
    } finally {
      done();
    }
  });

  test('a throwing signal is reported as n/a with its error, not a crash', () => {
    const { f, done } = repoFacts(true);
    try {
      const boom: Signal = { ...fixed(3, 1, 1), run: () => { throw new Error('bad input'); } };
      const r = scoreFacts(f, [boom, fixed(3, 2, 1)]);
      assert.equal(r.signals[0]?.applicable, false);
      assert.match(r.signals[0]?.value ?? '', /signal error \(bad input\)/);
    } finally {
      done();
    }
  });

  test('canonical JSON sorts keys at every depth and is stable', () => {
    const a = canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 2 } });
    assert.equal(a, '{\n  "a": {\n    "c": 2,\n    "d": [\n      3,\n      {\n        "y": 2,\n        "z": 1\n      }\n    ]\n  },\n  "b": 1\n}\n');
    assert.equal(canonicalJson(JSON.parse(a)), a);
  });
});
