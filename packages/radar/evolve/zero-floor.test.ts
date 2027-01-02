import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson } from '../../contract/contract.api.ts';
import {
  achievedMultiplier, buildBrief, evaluateCandidate, gainPct, gapMultiplier, goalScore, main, metricDomain, parseBenchOutput,
  parseGoal, parseGoals, progressToFloorPct, remainingMultiplier, renderBrief, type Goal, type Runners,
} from './index.ts';

const raw = {
  id: 'misses', title: 'No misses', domain: 'nonnegative-count', direction: 'min', metric: 'misses', unit: 'count',
  baseline: 3, physicalFloor: 0, roiWeight: 4, oracleCmd: ['node', 'oracle.ts'], benchCmd: ['node', 'measure.ts'],
};
const goal = (over: Record<string, unknown> = {}): Goal => parseGoal({ ...raw, ...over });

function runners(samples: number[]): Runners {
  return {
    oracle: () => ({ ok: true, tests: 1, pass: 1, fail: 0, skipped: 0, mutantKills: null, detail: 'ok' }),
    bench: () => samples.shift() ?? Number.NaN,
  };
}
function run(g: Goal, ...samples: number[]) {
  return evaluateCandidate({
    goal: g, candidateDiffFiles: ['src/search.ts'], hypothesisId: 'ordering', hypothesisSummary: 'use stable order', tombstones: [],
  }, runners(samples));
}

test('only an explicit minimizing count admits zero, including a perfect baseline', () => {
  assert.equal(goal({ baseline: 0 }).currentBest, 0);
  assert.equal(goal({ hardZero: false }).hardZero, false);
  for (const bad of [null, Number.NaN, Infinity, -1, 0.5, 2 ** 53]) {
    for (const key of ['baseline', 'currentBest']) assert.throws(() => goal({ [key]: bad }));
  }
  for (const over of [{ physicalFloor: 1 }, { direction: 'max' }, { currentBest: 4 }, { hardZero: 1 },
    { domain: undefined }, { domain: 'positive' }, { domain: 'latency' }]) {
    assert.throws(() => goal(over));
  }
  const latency = goal({ domain: undefined, physicalFloor: 1, unit: 'ms' });
  assert.throws(() => goal({ domain: 'positive', physicalFloor: 1, hardZero: true }), /hardZero requires/);
  assert.throws(() => goal({ domain: 'positive', direction: 'max', baseline: 0, currentBest: 1, physicalFloor: 1 }), /must be > 0/);
  assert.equal(latency.domain, 'positive');
  assert.equal(remainingMultiplier(latency), 3);
  assert.equal(metricDomain(goal({ domain: 'legacy', physicalFloor: 1 })), 'positive');
  assert.equal(run(latency, 1, 1, 0).verdict, 'REJECT_ORACLE');
  assert.equal(run(latency, 2, 1.5, 1).verdict, 'KEEP');
  assert.equal(run(latency, 2, 1.4, 1).improvement?.multiplier, 2.1429);
});

test('a zero floor requires three honest samples, holding it is neutral', () => {
  const v = run(goal(), 0, 0, 0);
  assert.equal(v.verdict, 'KEEP');
  assert.ok(v.improvement);
  const { gainPct: gain, netDeltaPct, absoluteDelta, multiplier, atFloor, samples } = v.improvement;
  assert.deepEqual([gain, netDeltaPct, absoluteDelta, multiplier, atFloor, samples], [100, 100, 3, null, true, [0, 0, 0]]);
  assert.equal(v.goal.currentBest, 0);
  const held = run(v.goal, 0, 0, 0);
  assert.equal(held.verdict, 'PASS');
  assert.equal(held.goal, v.goal);
  assert.equal(held.improvement, null);
  assert.equal(held.tombstone, null);
  assert.equal(gainPct(v.goal, 0, 0), 0);
  for (const counts of [[0, 0, 1], [1, 1, 1]]) {
    const worse = run(v.goal, ...counts);
    assert.equal(worse.verdict, 'REVERT');
    assert.match(worse.reason, /regression/);
    assert.equal(worse.tombstone?.currentBest, 0);
  }
  for (const g of [goal(), goal({ hardZero: true })]) {
    const mixed = run(g, 0, 0, 1);
    assert.equal(mixed.verdict, 'REVERT');
    assert.match(mixed.reason, /zero invariant or floor not sustained/);
  }
  assert.equal(run(goal({ hardZero: true }), 2, 1, 2).verdict, 'REVERT');
  assert.equal(run(goal({ hardZero: true }), 0, 0, 0).verdict, 'KEEP');
});

test('counts gate each sample and use the prior best for the delta and finite ratio', () => {
  for (const bad of [Number.NaN, Infinity, -1, 0.01, 2 ** 53]) {
    assert.equal(run(goal(), 1, 1, bad).verdict, 'REJECT_ORACLE');
  }
  const g = goal({ baseline: 12, currentBest: 5 });
  const imp = run(g, 4, 3, 2).improvement;
  assert.deepEqual([imp?.gainPct, imp?.absoluteDelta, imp?.multiplier, imp?.atFloor], [40, 2, 5 / 3, false]);
  assert.equal(gainPct(g, 1, 3), 200 / 3);
  assert.equal(run(g, 4, 5, 5).verdict, 'PASS');
  assert.equal(run(g, 6, 6, 6).reason, 'regression');
  assert.equal(parseBenchOutput('{"value":0}'), 0);
  for (const bad of ['{}', '{"value":null}', '{"value":1,"value":0}', '{"value":1e999}', '{']) {
    assert.ok(Number.isNaN(parseBenchOutput('{"value":0}\n' + bad)));
  }
});

test('linear progress, score and brief have no infinite ratios', () => {
  const half = goal({ baseline: 4, currentBest: 2 });
  assert.equal(progressToFloorPct(half), 50);
  assert.equal(goalScore(half), 2);
  assert.deepEqual([achievedMultiplier(half), gapMultiplier(half), remainingMultiplier(half)], [2, null, null]);
  assert.match(renderBrief(buildBrief(goal({ hardZero: true }), [])), /all 3 counts/);
  for (const g of [goal({ baseline: 0 }), goal({ currentBest: 0 })]) {
    const b = buildBrief(g, []);
    assert.equal(goalScore(g), 0);
    assert.equal(b.progressToFloorPct, 100);
    assert.deepEqual([b.achievedMultiplier, b.gapMultiplier, b.remainingMultiplier], [null, null, null]);
    assert.deepEqual(parseJson(renderBrief(b)), {
      ...b, gapMultiplier: 'at floor', achievedMultiplier: 'at floor', remainingMultiplier: 'at floor',
    });
  }
});

test('CLI writes zero once and reloads it for status, next and PASS without appending', t => {
  const root = mkdtempSync(join(tmpdir(), 'zero-count-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const goals = join(root, 'goals.json'), log = join(root, 'log.jsonl'), tomb = join(root, 'dead.jsonl');
  const args = ['--goals', goals, '--log', log, '--tombstones', tomb];
  const evaluate = ['evaluate', ...args, '--write', '--goal', 'misses', '--diff-file', 'src/index.ts', '--hypothesis-id', 'a', '--summary', 'order'];
  const lines: string[] = [];
  const io = { out: (s: string) => lines.push(s), err: assert.fail, runners: runners([0, 0, 0, 0, 0, 0]) };
  const save = (...items: Goal[]) => writeFileSync(goals, JSON.stringify({ schema: 'siso.impossible-goals/1', goals: items }));
  save(goal());
  assert.equal(main(['status', ...args], io), 0);
  assert.match(lines.join(' '), /undefined/);
  assert.equal(main(['next', ...args], io), 0);
  assert.match(lines.at(-1) ?? '', /"score":4/);
  assert.match(lines.at(-1) ?? '', /"remainingMultiplier":"undefined"/);
  assert.equal(main(evaluate, io), 0);
  const kept = parseGoals(parseJson(readFileSync(goals, 'utf8'))).goals[0];
  assert.ok(kept);
  assert.equal(kept.currentBest, 0);
  const before = readFileSync(log, 'utf8');
  assert.match(before, /"multiplier":null/);
  assert.equal(main(evaluate, io), 0);
  assert.match(lines.at(-1) ?? '', /"PASS"/);
  assert.equal(readFileSync(log, 'utf8'), before);
  assert.equal(existsSync(tomb), false);
  assert.equal(main(['next', ...args], io), 0);
  assert.match(lines.at(-1) ?? '', /"done":true/);
  save(kept, goal({ domain: 'timing', id: 'speed', baseline: 12, currentBest: 6, physicalFloor: 3 }));
  assert.equal(main(['status', ...args], io), 0);
  assert.match(lines.at(-1) ?? '', /2.00x achieved of 4.00x.*excluded 1/);
  assert.match(lines.join(' '), /at floor.*100.00%/);
  assert.doesNotMatch(lines.join(' '), /NaN|Infinity/);
});
