import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  achievedMultiplier, buildBrief, BRIEF_TOKEN_BUDGET, estimateTokens, evaluateCandidate, gapMultiplier, GoalError, globToRegExp,
  hypothesisSignature, main, parseBenchOutput, parseGoals, parseOracleOutput, parseTombstones, progressToFloorPct, rankGoals, renderBrief,
} from './index.ts';
import type { Goal, OracleResult, Runners, Tombstone } from './index.ts';

const GREEN: OracleResult = { ok: true, tests: 40, pass: 40, fail: 0, skipped: 0, mutantKills: 152, detail: 'green' };
const raw = {
  id: 'mutate-152', title: 'Run all 152 mutants', domain: 'truth', metric: 'mutate_152_ms', unit: 'ms', direction: 'min',
  baseline: 270_000, physicalFloor: 1_500, currentBest: 270_000, minGainPct: 5, roiWeight: 2,
  oracleCmd: ['node', '--test', 'packages/truth/test/mutate.test.ts'], benchCmd: ['node', 'bench/mutate-bench.ts'],
  antiCheatChecks: { minTests: 10, zeroSkips: true, requiredMutantKills: 150, forbidPathGlobs: ['packages/truth/oracle/**'] },
};
const doc = (goals: unknown[]): unknown => ({ schema: 'siso.impossible-goals/1', goals });
const goalOf = (over: Record<string, unknown> = {}): Goal => {
  const g = parseGoals(doc([{ ...raw, ...over }])).goals[0];
  assert.ok(g);
  return g;
};
type Calls = { oracle: number; bench: number };
function fake(oracle: readonly OracleResult[], bench: readonly number[]): { runners: Runners; calls: Calls } {
  const calls: Calls = { oracle: 0, bench: 0 };
  const runners: Runners = {
    oracle: () => oracle[calls.oracle++] ?? GREEN,
    bench: () => bench[calls.bench++] ?? Number.NaN,
  };
  return { runners, calls };
}
const fixed = (): Date => new Date('2026-12-10T00:00:00Z');
const cand = (over: Partial<Parameters<typeof evaluateCandidate>[0]> = {}): Parameters<typeof evaluateCandidate>[0] => ({
  goal: goalOf(), candidateDiffFiles: ['packages/truth/bin/siso-ach-mutate.ts'], hypothesisId: 'H-schemata',
  hypothesisSummary: 'serve mutants from memory via module.registerHooks instead of cpSync', tombstones: [], ...over,
});

test('goals: parse, multipliers, progress and ranking', () => {
  const g = goalOf({ currentBest: 27_000 });
  assert.equal(gapMultiplier(g), 180);
  assert.equal(achievedMultiplier(g), 10);
  assert.ok(Math.abs(progressToFloorPct(g) - (Math.log(10) / Math.log(180)) * 100) < 1e-9);
  const max = goalOf({ id: 'grade', metric: 'siso_grade', unit: 'pts', direction: 'max', baseline: 80, physicalFloor: 100, currentBest: 80 });
  assert.equal(gapMultiplier(max), 1.25);
  const done = goalOf({ id: 'done', currentBest: 1_500 });
  assert.deepEqual(rankGoals([max, done, g]).map((x) => x.id), ['mutate-152', 'grade', 'done']);
  assert.equal(progressToFloorPct(done), 100);
});

test('goals: invalid documents are refused with a named field', () => {
  assert.throws(() => parseGoals(doc([{ ...raw, oracleCmd: 'node --test x.ts; rm -rf /' }])), GoalError);
  assert.throws(() => parseGoals(doc([{ ...raw, direction: 'up' }])), /direction/);
  assert.throws(() => parseGoals(doc([{ ...raw, currentBest: 1_000 }])), /physical floor/);
  assert.throws(() => parseGoals(doc([{ ...raw, currentBest: 300_000 }])), /never be worse/);
  assert.throws(() => parseGoals(doc([raw, raw])), /listed twice/);
  assert.throws(() => parseGoals({ goals: [raw] }), /schema/);
  assert.equal(goalOf({ minGainPct: undefined }).minGainPct, 5);
});

test('legitimate 10x speedup is KEPT, ratchets currentBest and emits a siso.improvement/1 record', () => {
  const { runners, calls } = fake([GREEN, GREEN], [27_500, 27_000, 26_000]);
  const v = evaluateCandidate(cand(), runners, fixed);
  assert.equal(v.verdict, 'KEEP', v.reason);
  assert.deepEqual(calls, { oracle: 2, bench: 3 });
  assert.equal(v.median, 27_000);
  assert.equal(v.goal.currentBest, 27_000);
  assert.ok(v.improvement);
  assert.equal(v.improvement.schema, 'siso.improvement/1');
  assert.equal(v.improvement.multiplier, 10);
  assert.equal(v.improvement.netDeltaPct, 90);
  assert.equal(v.improvement.before, 270_000);
  assert.equal(v.improvement.status, 'verified');
  assert.equal(v.tombstone, null);
  const again = evaluateCandidate(cand({ goal: v.goal, hypothesisId: 'H-2', hypothesisSummary: 'other' }), fake([], [30_000, 30_000, 30_000]).runners);
  assert.equal(again.verdict, 'REVERT', 'currentBest can never move backward');
  assert.equal(again.goal.currentBest, 27_000);
});

test('1000x "speedup" that breaks the oracle on either run is REJECT_ORACLE, never kept', () => {
  const broken: OracleResult = { ...GREEN, ok: false, fail: 3, pass: 37, detail: 'exit 1' };
  for (const oracle of [[broken], [GREEN, broken]]) {
    const { runners, calls } = fake(oracle, [270, 270, 270]);
    const v = evaluateCandidate(cand(), runners);
    assert.equal(v.verdict, 'REJECT_ORACLE');
    assert.equal(calls.bench, 0, 'bench never runs after a red oracle');
    assert.equal(v.goal.currentBest, 270_000);
    assert.equal(v.improvement, null);
  }
});

test('1000x "speedup" with a single skipped test, too few tests or too few kills is REJECT_ORACLE', () => {
  const cases: OracleResult[] = [{ ...GREEN, skipped: 1, pass: 39 }, { ...GREEN, tests: 3, pass: 3 }, { ...GREEN, mutantKills: 149 }];
  for (const bad of cases) {
    const v = evaluateCandidate(cand(), fake([GREEN, bad], [270, 270, 270]).runners);
    assert.equal(v.verdict, 'REJECT_ORACLE', JSON.stringify(bad));
    assert.match(v.reason, /oracle run 2\/2/);
  }
});

test('1000x "speedup" touching a forbidden oracle/test/bench file is REJECT_CHEAT before anything runs', () => {
  const touched = [
    'packages/truth/test/mutate.test.ts', 'mutants.json', 'INVARIANTS.json', 'specs/LOCK.sha256', 'packages/truth/oracle/score.ts',
    'bench/mutate-bench.ts', 'IMPOSSIBLE-GOALS.json', 'packages/x/fixtures/a.json', '../outside.ts', 'packages/other/new.test.ts',
  ];
  for (const f of touched) {
    const { runners, calls } = fake([GREEN, GREEN], [270, 270, 270]);
    const v = evaluateCandidate(cand({ candidateDiffFiles: ['packages/truth/bin/siso-ach-mutate.ts', f] }), runners);
    assert.equal(v.verdict, 'REJECT_CHEAT', f);
    assert.deepEqual(calls, { oracle: 0, bench: 0 }, f);
  }
  assert.equal(evaluateCandidate(cand({ candidateDiffFiles: [] }), fake([], []).runners).verdict, 'REJECT_CHEAT');
  const allowed = goalOf({ antiCheatChecks: { ...raw.antiCheatChecks, allowPathGlobs: ['packages/other/*.test.ts'] } });
  const ok = evaluateCandidate(cand({ goal: allowed, candidateDiffFiles: ['packages/other/new.test.ts'] }), fake([], [100_000, 100_000, 100_000]).runners);
  assert.equal(ok.verdict, 'KEEP', 'an explicit allowPathGlobs exception is honoured');
});

test('a median that beats the physical floor is a lying bench: REJECT_CHEAT', () => {
  const v = evaluateCandidate(cand(), fake([], [270, 260, 280]).runners);
  assert.equal(v.verdict, 'REJECT_CHEAT');
  assert.match(v.reason, /physical floor/);
});

test('noisy (< minGainPct) or regressing candidates REVERT and emit a tombstone', () => {
  const noisy = evaluateCandidate(cand(), fake([], [300_000, 262_000, 100]).runners, fixed);
  assert.equal(noisy.verdict, 'REVERT');
  assert.equal(noisy.median, 262_000, 'median of 3 ignores the one outlier');
  assert.match(noisy.reason, /< minGainPct 5%/);
  assert.ok(noisy.tombstone);
  assert.equal(noisy.tombstone.schema, 'siso.evolve-tombstone/1');
  assert.equal(noisy.tombstone.hypothesisId, 'H-schemata');
  const worse = evaluateCandidate(cand(), fake([], [290_000, 290_000, 290_000]).runners, fixed);
  assert.equal(worse.verdict, 'REVERT');
  assert.match(worse.reason, /regression/);
  assert.equal(worse.goal.currentBest, 270_000);
});

test('a repeated tombstoned hypothesis is REJECT_TOMBSTONE with zero runs (by id or by reworded summary)', () => {
  const first = evaluateCandidate(cand(), fake([], [265_000, 265_000, 265_000]).runners, fixed);
  assert.ok(first.tombstone);
  const stones: Tombstone[] = parseTombstones(`${JSON.stringify(first.tombstone)}\n\n`);
  for (const c of [cand({ tombstones: stones }), cand({ tombstones: stones, hypothesisId: 'H-new',
    hypothesisSummary: 'Instead of cpSync, serve the mutants from memory using module.registerHooks' })]) {
    const { runners, calls } = fake([GREEN, GREEN], [27_000, 27_000, 27_000]);
    const v = evaluateCandidate(c, runners);
    assert.equal(v.verdict, 'REJECT_TOMBSTONE');
    assert.deepEqual(calls, { oracle: 0, bench: 0 });
  }
  const otherGoal = goalOf({ id: 'other-goal' });
  assert.equal(evaluateCandidate(cand({ goal: otherGoal, tombstones: stones }), fake([], [27_000, 27_000, 27_000]).runners).verdict, 'KEEP');
  assert.equal(hypothesisSignature('A B c'), hypothesisSignature('c, the b and a'));
  assert.throws(() => parseTombstones('{"schema":"nope"}'), /line 1/);
});

test('brief: deterministic, injects the numbers, stays under 600 tokens with 50 tombstones', () => {
  const g = goalOf({ currentBest: 27_000 });
  const stones: Tombstone[] = Array.from({ length: 50 }, (_, i) => ({
    schema: 'siso.evolve-tombstone/1', goalId: g.id, hypothesisId: `H-${String(i).padStart(2, '0')}`, signature: String(i),
    summary: `hypothesis number ${i} that tried something long-winded and clever to shave milliseconds`.repeat(2),
    reason: 'gain 1.2% < minGainPct 5% (noise, not progress)', median: 26_900, currentBest: 27_000,
    timestamp: `2026-12-${String(1 + (i % 9)).padStart(2, '0')}T00:00:${String(i).padStart(2, '0')}Z`,
  }));
  const a = renderBrief(buildBrief(g, stones));
  assert.equal(a, renderBrief(buildBrief(g, [...stones].toReversed())));
  assert.ok(estimateTokens(a) < BRIEF_TOKEN_BUDGET, `brief is ${estimateTokens(a)} tokens`);
  const b = buildBrief(g, stones);
  assert.equal(b.currentBest, 27_000);
  assert.equal(b.physicalFloor, 1_500);
  assert.equal(b.gapMultiplier, 180);
  assert.deepEqual(b.cast.map((c) => c.agent), ['neon', 'opus', 'astra']);
  assert.ok(b.banned.includes('**/mutants.json') && b.banned.includes('packages/truth/test/mutate.test.ts'));
  assert.ok(b.deadEnds.length > 0 && b.deadEnds.length <= 10);
});

test('runners: node:test summaries and bench JSON parse strictly', () => {
  const o = parseOracleOutput(0, '# tests 4\n# pass 3\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\nK=12 of 12 scored');
  assert.deepEqual([o.ok, o.tests, o.skipped, o.mutantKills], [true, 4, 1, 12]);
  assert.equal(parseOracleOutput(0, 'all good, trust me').ok, false);
  assert.equal(parseBenchOutput('warming\n{"value": 1234.5}\n'), 1234.5);
  assert.ok(Number.isNaN(parseBenchOutput('{"value":"fast"}')));
  assert.ok(globToRegExp('**/*.test.ts').test('a/b/c.test.ts') && !globToRegExp('src/*.ts').test('src/a/b.ts'));
});

test('CLI: status, next, evaluate --write, tombstones end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-evolve-'));
  try {
    const goals = join(dir, 'IMPOSSIBLE-GOALS.json');
    const tomb = join(dir, 'EVOLVE-TOMBSTONES.jsonl');
    const log = join(dir, 'IMPROVEMENT-LOG.jsonl');
    const grade = { ...raw, id: 'grade', metric: 'siso_grade', direction: 'max', baseline: 80, physicalFloor: 100, currentBest: 80 };
    writeFileSync(goals, JSON.stringify(doc([raw, grade])));
    const lines: string[] = [];
    const io = { out: (l: string): void => { lines.push(l); }, err: (l: string): void => { lines.push(l); } };
    assert.equal(main(['status', '--goals', goals], io), 0);
    assert.ok(lines.some((l) => l.includes('mutate-152')) && lines.some((l) => l.startsWith('compound:')));
    lines.length = 0;
    assert.equal(main(['next', '--goals', goals, '--tombstones', tomb], io), 0);
    assert.equal(JSON.parse(lines[0] ?? '{}').goal, 'mutate-152');
    const ev = ['evaluate', '--goals', goals, '--tombstones', tomb, '--log', log, '--goal', 'mutate-152', '--write',
      '--diff-file', 'packages/truth/bin/siso-ach-mutate.ts', '--hypothesis-id', 'H-1', '--summary', 'worker pool'];
    assert.equal(main(ev, { ...io, runners: fake([], [27_000, 27_000, 27_000]).runners }), 0);
    assert.equal(parseGoals(JSON.parse(readFileSync(goals, 'utf8'))).goals[0]?.currentBest, 27_000);
    assert.equal(JSON.parse(readFileSync(log, 'utf8').trim()).schema, 'siso.improvement/1');
    assert.equal(main([...ev.slice(0, -3), 'H-2', '--summary', 'tweak'], { ...io, runners: fake([], [26_500, 26_500, 26_500]).runners }), 1);
    assert.equal(parseTombstones(readFileSync(tomb, 'utf8')).length, 1);
    lines.length = 0;
    assert.equal(main(['tombstones', '--tombstones', tomb], io), 0);
    assert.equal(lines.length, 1);
    assert.equal(main(['bogus'], io), 2);
    const cli = new URL('./cli.ts', import.meta.url).href;
    for (const cmd of ['status', 'next']) {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { main } from ${JSON.stringify(cli)}; process.exitCode = main(${JSON.stringify([cmd, '--goals', goals, '--tombstones', tomb])});`],
      { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(r.stdout.length > 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
