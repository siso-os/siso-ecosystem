// Catches: an innocent pull request that is rebuilt or thrown out for the failure of an unrelated one; two that can break each other and are
// called independent; the wrong culprit; savings that do not add up; and a pull request that is blamed for a snapshot of its old head.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, must, put } from '../../test-support/support.ts';
import {
  gitRun, partitionIndependentLanes, planSpeculativeBatch, recoverOnFailure, verifyQueueSnapshotFreshness,
  type ConflictGraph, type QueuedPr, type RunOutcome, type TrainPlan,
} from './index.ts';

const pr = (number: number, files: string | readonly string[], dependsOn: readonly number[] = []): QueuedPr =>
  ({ number, headSha: String(number).padStart(40, '0'), changedFiles: typeof files === 'string' ? [files] : files, dependsOn });
const GRAPH: ConflictGraph = { dependencies: { ci: ['core'], db: ['core'], loop: [], core: [], app: ['ci', 'db'] }, inert: ['docs/**'] };
const lanes = (prs: readonly QueuedPr[], graph?: ConflictGraph): (readonly number[])[] => partitionIndependentLanes(prs, graph).lanes.map((l) => l.prs);
const id = (...numbers: number[]): string => numbers.map((n) => `${n}@${String(n).padStart(40, '0')}`).join('+');
const results = (green: readonly number[][], red: readonly number[][]): Map<string, RunOutcome> =>
  new Map([...green.map((g) => [id(...g), 'green'] as const), ...red.map((r) => [id(...r), 'red'] as const)]);

test('pull requests share a lane when any package can see both', () => {
  assert.deepEqual(lanes([pr(1, 'packages/ci/a.ts'), pr(2, 'packages/loop/a.ts'), pr(3, 'packages/ci/b.ts')], GRAPH), [[1, 3], [2]]);
  assert.deepEqual(lanes([pr(1, 'packages/loop/a.ts'), pr(2, 'packages/core/a.ts'), pr(3, 'packages/ci/a.ts')], GRAPH), [[1], [2, 3]], 'an import');
  assert.deepEqual(lanes([pr(1, 'packages/ci/a.ts'), pr(2, 'packages/db/a.ts')], GRAPH), [[1, 2]], 'app sees both, though neither touches it');
  assert.deepEqual(lanes([pr(1, 'packages/ci/a.ts'), pr(2, 'packages/db/a.ts')]), [[1], [2]], 'without a graph this pair is missed');
  assert.deepEqual([partitionIndependentLanes([], GRAPH).basis, partitionIndependentLanes([]).basis],
      ['dependency-closure', 'paths-only'], 'and the answer says so');
});

test('what could reach everything joins all lanes; inert files and stacks count as they are', () => {
  const two = [pr(1, 'packages/ci/a.ts'), pr(2, 'packages/loop/a.ts')];
  for (const files of [['package-lock.json'], ['.github/workflows/ci.yml'], [], ['packages/unknown/a.ts']])
      assert.deepEqual(lanes([...two, pr(3, files)], GRAPH), [[1, 2, 3]], files.join());
  assert.deepEqual(lanes([...two, pr(3, 'docs/a.md'), pr(4, 'docs/a.md')], GRAPH), [[1], [2], [3, 4]]);
  assert.deepEqual(lanes([...two, pr(3, 'docs/b.md', [2])], GRAPH), [[1], [2, 3]]);
  assert.throws(() => lanes([pr(1, 'a'), pr(1, 'b')]), /twice/);
  assert.throws(() => planSpeculativeBatch([pr(1, 'docs/a', [2]), pr(2, 'docs/b')], GRAPH), /queued before/);
});

test('every split is right for random queues: across lanes nothing meets, inside a lane everything is connected', () => {
  let seed = 7;
  const next = (n: number): number => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const names = Object.keys(must(GRAPH.dependencies)), sees = (name: string): string[] => [name, ...(GRAPH.dependencies?.[name] ?? []).flatMap(sees)];
  for (let round = 0; round < 300; round++) {
    const prs = Array.from({ length: 1 + next(7) }, (_, i) => pr(i + 1, Array.from({ length: 1 + next(2) },
          () => `packages/${must(names[next(names.length)])}/f${next(9)}.ts`)));
    const touched = new Map(prs.map((p) => [p.number, p.changedFiles.map((f) => must(f.split('/')[1]))]));
    const meet = (a: number, b: number): boolean => names.some((n) => [a, b].every((x) => must(touched.get(x)).some((t) => sees(n).includes(t))));
    const split = lanes(prs, GRAPH), laneOf = (n: number): number => split.findIndex((l) => l.includes(n));
    assert.deepEqual(split.flat().toSorted((a, b) => a - b), prs.map((p) => p.number));
    for (const a of touched.keys()) for (const b of touched.keys()) if (a < b && meet(a, b)) assert.equal(laneOf(a), laneOf(b));
    for (const lane of split) {
      const linked = new Set(lane.slice(0, 1));
      for (const a of linked) for (const b of lane) if (meet(a, b)) linked.add(b);
      assert.equal(linked.size, lane.length);
    }
  }
});

const A = 'packages/ci/a.ts', B = 'packages/loop/a.ts';
test('a red pull request costs only those behind it in its own lane', () => {
  const plan = planSpeculativeBatch([pr(1, A), pr(2, B), pr(3, A), pr(4, B), pr(5, A), pr(6, B)], GRAPH);
  assert.deepEqual(plan.runs.map((r) => r.id), [id(1), id(1, 3), id(1, 3, 5), id(2), id(2, 4), id(2, 4, 6)]);
  const after = recoverOnFailure(plan, results([[1], [1, 3], [1, 3, 5]], [[2]]));
  assert.deepEqual(after.evicted, [{ pr: 2, reason: 'failed', because: 2 }]);
  assert.deepEqual(after.landable, [1, 3, 5], 'the other lane lands whole');
  assert.deepEqual(after.plan.runs.map((r) => r.id), [id(4), id(4, 6)]);
  // Serial: six runs, then 3, 4, 5 and 6 again. Lanes: six runs, then 4 and 6.
  assert.deepEqual(after.savings, { trainRuns: 8, serialRuns: 10, saved: 2 });
});

test('the green prefix stays, the culprit leaves, a second failure adds up', () => {
  const plan = planSpeculativeBatch([1, 2, 3, 4, 5].map((n) => pr(n, A)), GRAPH), first = results([[1], [1, 2]], [[1, 2, 3], [1, 2, 3, 4], [1, 2, 3, 4, 5]]);
  const once = recoverOnFailure(plan, first);
  assert.deepEqual([once.evicted.map((e) => e.pr), once.landable, once.plan.runs.map((r) => r.id)], [[3], [1, 2], [id(1, 2, 4), id(1, 2, 4, 5)]]);
  const twice = recoverOnFailure(once.plan, new Map([...first, ...results([], [[1, 2, 4]])]));
  assert.deepEqual([twice.evicted.map((e) => e.pr), twice.landable, twice.plan.runs.map((r) => r.id)], [[4], [1, 2], [id(1, 2, 5)]]);
  assert.deepEqual(twice.savings, { trainRuns: 8, serialRuns: 8, saved: 0 }, 'one lane has nothing to save, and the plan says so');
  const last = recoverOnFailure(twice.plan, new Map([...first, ...results([[1, 2, 5]], [])]));
  assert.deepEqual([last.evicted, last.landable, last.plan.runs], [[], [1, 2, 5], []]);
});

test('nobody is evicted while the prefix before the red one is still running', () => {
  const plan = planSpeculativeBatch([1, 2, 3].map((n) => pr(n, A)), GRAPH), waiting = recoverOnFailure(plan, results([[1]], [[1, 2, 3]]));
  assert.deepEqual([waiting.evicted, waiting.landable, waiting.probes, waiting.plan.runs], [[], [1], [], []]);
});

test('what is stacked on the culprit leaves with it, and a new head loses the old result', () => {
  const plan = planSpeculativeBatch([pr(1, A), pr(2, B, [1]), pr(3, 'docs/x', [2]), pr(4, A)], GRAPH), after = recoverOnFailure(plan, results([], [[1]]));
  assert.deepEqual(after.evicted.map((e) => [e.pr, e.reason]), [[1, 'failed'], [2, 'depends-on-failed'], [3, 'depends-on-failed']]);
  assert.deepEqual(after.plan.runs.map((r) => r.id), [id(4)]);
  const pushed = planSpeculativeBatch([{ ...pr(1, A), headSha: 'f'.repeat(40) }], GRAPH);
  assert.deepEqual(recoverOnFailure(pushed, results([], [[1]])).evicted, []);
});

test('head mode finds any culprit in at most log2 probes', () => {
  for (let n = 1; n <= 17; n++) for (let bad = 1; bad <= n; bad++) {
    let plan: TrainPlan = planSpeculativeBatch(Array.from({ length: n }, (_, i) => pr(i + 1, A)), GRAPH, 'head');
    assert.equal(plan.runs.length, 1);
    const seen = new Map<string, RunOutcome>();
    let probes = 0, evicted: number[] = [];
    for (let step = 0; step < 12 && evicted.length === 0; step++) {
      for (const run of plan.runs) seen.set(run.id, run.includes.includes(bad) ? 'red' : 'green');
      const after = recoverOnFailure(plan, seen);
      probes += after.probes.length;
      evicted = after.evicted.map((e) => e.pr);
      ({ plan } = after);
    }
    assert.deepEqual(evicted, [bad]);
    assert.ok(probes <= Math.ceil(Math.log2(n)), `${n} entries, #${bad}: ${probes} probes`);
  }
});

/** main, a pull request with a wrong commit and then its fix, and another entry that the queue put in front. */
function queue(t: TestContext) {
  const at = makeTmp(t, 'queue'), git = (...args: string[]): string => gitRun(args, at);
  const lines = (first: string, last: string): string => `${first}\n${'same\n'.repeat(12)}${last}\n`;
  const commit = (message: string): string => { git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  put(at, { 'a.txt': lines('one', 'end'), 'b.txt': 'b\n' });
  const main = commit('main');
  git('checkout', '-qb', 'front');
  put(at, { 'a.txt': lines('one', 'front') });
  const front = commit('front');
  git('checkout', '-qb', 'pull', main);
  put(at, { 'a.txt': lines('wrong', 'end'), 'b.txt': 'changed\n' });
  const stale = commit('pull');
  const squash = (parent: string, head: string): string => must(git('merge-tree', '--write-tree', parent, head).split('\n')[0]);
  return { at, git, put: (files: Record<string, string>) => { put(at, files); }, lines, commit, main, front, stale, squash };
}

test('a snapshot of the old head is never blamed on the pull request', (t) => {
  const q = queue(t), source = { repoRoot: q.at, parentSha: q.front };
  q.put({ 'a.txt': q.lines('right', 'end') });
  const fixed = q.commit('fix');
  const now = verifyQueueSnapshotFreshness(fixed, q.squash(q.front, fixed), ['a.txt', 'b.txt'], source);
  assert.equal(now.fresh, true, 'stacked on another change of the same file');
  const old = verifyQueueSnapshotFreshness(fixed, q.squash(q.front, q.stale), ['a.txt', 'b.txt'], source);
  assert.ok(!old.fresh);
  assert.deepEqual([old.reason, old.staleFiles], ['stale-snapshot', ['a.txt']]);
  const other = verifyQueueSnapshotFreshness(fixed, q.squash(q.main, fixed), ['a.txt', 'b.txt'], source);
  assert.equal(other.fresh ? '' : other.reason, 'stale-snapshot', 'the right head on another parent');
});

test('a last push that only took a line back is seen too', (t) => {
  const q = queue(t);
  q.put({ 'a.txt': q.lines('one', 'end') });
  const reverted = q.commit('take it back'), old = q.squash(q.main, q.stale);
  const verdict = verifyQueueSnapshotFreshness(reverted, old, ['b.txt'], { repoRoot: q.at, parentSha: q.main });
  assert.deepEqual(verdict.fresh ? [] : verdict.staleFiles, ['a.txt']);
});

test('a wrong list of files, a conflict and an unknown object are not fresh', (t) => {
  const q = queue(t), source = { repoRoot: q.at, parentSha: q.main }, tree = q.squash(q.main, q.stale);
  const reason = (...args: Parameters<typeof verifyQueueSnapshotFreshness>): string => { const v = verifyQueueSnapshotFreshness(...args);
      return v.fresh ? 'fresh' : v.reason; };
  assert.equal(reason(q.stale, tree, ['a.txt', 'b.txt'], source), 'fresh');
  assert.equal(reason(q.stale, tree, ['a.txt'], source), 'patch-files-mismatch');
  assert.equal(reason(q.stale, tree, ['a.txt', 'b.txt', 'c.txt'], source), 'patch-files-mismatch');
  assert.equal(reason('e'.repeat(40), tree, ['a.txt', 'b.txt'], source), 'bad-object');
  assert.equal(reason(q.stale, 'e'.repeat(40), ['a.txt', 'b.txt'], source), 'bad-object');
  assert.equal(reason('--output=x', tree, ['a.txt', 'b.txt'], source), 'bad-object');
  q.git('checkout', '-qb', 'clash', q.main);
  q.put({ 'a.txt': q.lines('clash', 'end') });
  assert.equal(reason(q.stale, tree, ['a.txt', 'b.txt'], { repoRoot: q.at, parentSha: q.commit('clash') }), 'conflict');
});

test('the command plans, recovers and judges a snapshot', (t) => {
  const q = queue(t), bin = join(KIT_ROOT, 'packages/fleet/bin/speculative-train.ts'), prs = [pr(1, A), pr(2, B)];
  put(q.at, { 'queue.json': { prs, conflictGraph: GRAPH, outcomes: { [id(2)]: 'red' } }, 'bad.json': { prs: [{ number: 1 }] } });
  const cli = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: q.at, encoding: 'utf8', timeout: 60_000 });
  const planned = cli('plan', '--queue', 'queue.json');
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /"reason": "failed"/);
  assert.equal(cli('plan', '--queue', 'bad.json').status, 2);
  const fresh = (tree: string) => cli('fresh', '--head', q.stale, '--tree', tree, '--parent', q.main, '--file', 'a.txt', '--file', 'b.txt').status;
  assert.deepEqual([fresh(q.squash(q.main, q.stale)), fresh(q.squash(q.front, q.stale))], [0, 1]);
});
