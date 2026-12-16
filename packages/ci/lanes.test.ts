// Focused unit tests for pure CI lane conflict analysis (packages/ci/lanes.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CiGraph } from './engine.api.ts';
import {
  isResolutionManifest,
  LANE_PLAN_SCHEMA,
  LaneValidationError,
  planLanes,
  PROPOSAL_NOTICE,
} from './lanes.ts';

test('independent disjoint changes schedule into one parallel lane and return JSON-serializable proposal', () => {
  const graph: CiGraph = {
    files: ['packages/alpha/mod.ts', 'packages/beta/mod.ts', 'packages/common/util.ts'],
    tests: ['packages/alpha/mod.test.ts', 'packages/beta/mod.test.ts'],
    edges: [
      ['packages/alpha/mod.ts', 'packages/common/util.ts'],
      ['packages/beta/mod.ts', 'packages/common/util.ts'],
      ['packages/alpha/mod.test.ts', 'packages/alpha/mod.ts'],
      ['packages/beta/mod.test.ts', 'packages/beta/mod.ts'],
    ],
  };

  const plan = planLanes(graph, [
    { id: 'chg-alpha', files: ['packages/alpha/mod.ts'], registries: ['reg-alpha'] },
    { id: 'chg-beta', files: ['./packages/beta/mod.ts'], registries: ['reg-beta'] },
  ]);

  assert.equal(plan.schema, LANE_PLAN_SCHEMA);
  assert.equal(plan.proposalOnly, true);
  assert.equal(plan.safeToMerge, false);
  assert.equal(plan.notice, PROPOSAL_NOTICE);
  assert.deepEqual(plan.lanes, [['chg-alpha', 'chg-beta']]);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.barriers, []);
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan);
});

test('planted case: two disjoint changes hitting a common transitive consumer and common test serialize', () => {
  const graph: CiGraph = {
    files: [
      'packages/a/leaf.ts',
      'packages/a/mid.ts',
      'packages/b/leaf.ts',
      'packages/shared/consumer.ts',
    ],
    tests: [
      'packages/a/leaf.test.ts',
      'packages/b/leaf.test.ts',
      'packages/shared/consumer.test.ts',
    ],
    edges: [
      ['packages/a/mid.ts', 'packages/a/leaf.ts'],
      ['packages/shared/consumer.ts', 'packages/a/mid.ts'],
      ['packages/shared/consumer.ts', 'packages/b/leaf.ts'],
      ['packages/a/leaf.test.ts', 'packages/a/leaf.ts'],
      ['packages/b/leaf.test.ts', 'packages/b/leaf.ts'],
      ['packages/shared/consumer.test.ts', 'packages/shared/consumer.ts'],
    ],
  };

  const plan = planLanes(graph, [
    { id: 'pr-high', files: ['packages/a/leaf.ts'] },
    { id: 'pr-low', files: ['packages/b/leaf.ts'] },
  ]);

  assert.deepEqual(plan.lanes, [['pr-high'], ['pr-low']]);
  assert.equal(plan.conflicts.some((c) => c.kind === 'file-collision'), false);
  const dep = plan.conflicts.find((c) => c.kind === 'transitive-overlap');
  assert.ok(dep);
  assert.equal(dep.a, 'pr-high');
  assert.equal(dep.b, 'pr-low');
  assert.deepEqual(dep.items, ['packages/shared/consumer.ts']);
  assert.match(dep.reason, /packages\/shared\/consumer\.ts/);

  const sharedTest = plan.conflicts.find((c) => c.kind === 'common-impacted-test');
  assert.ok(sharedTest);
  assert.deepEqual(sharedTest.items, ['packages/shared/consumer.test.ts']);
  assert.match(sharedTest.reason, /packages\/shared\/consumer\.test\.ts/);

  // Reversing input priority flips the lane order deterministically.
  const reversed = planLanes(graph, [
    { id: 'pr-low', files: ['packages/b/leaf.ts'] },
    { id: 'pr-high', files: ['packages/a/leaf.ts'] },
  ]);
  assert.deepEqual(reversed.lanes, [['pr-low'], ['pr-high']]);
});

test('planted case: dependency cycles terminate cleanly and isolate conflicting cycle members', () => {
  const graph: CiGraph = {
    files: [
      'packages/cycle/a.ts',
      'packages/cycle/b.ts',
      'packages/cycle/c.ts',
      'packages/iso/solo.ts',
    ],
    tests: ['packages/cycle/a.test.ts', 'packages/iso/solo.test.ts'],
    edges: [
      ['packages/cycle/a.ts', 'packages/cycle/b.ts'],
      ['packages/cycle/b.ts', 'packages/cycle/c.ts'],
      ['packages/cycle/c.ts', 'packages/cycle/a.ts'],
      ['packages/cycle/a.ts', 'packages/cycle/a.ts'],
      ['packages/cycle/a.test.ts', 'packages/cycle/a.ts'],
      ['packages/iso/solo.test.ts', 'packages/iso/solo.ts'],
    ],
  };

  const plan = planLanes(graph, [
    { id: 'cyc-1', files: ['packages/cycle/a.ts'] },
    { id: 'cyc-2', files: ['packages/cycle/b.ts'] },
    { id: 'iso-1', files: ['packages/iso/solo.ts'] },
  ]);

  assert.deepEqual(plan.lanes, [['cyc-1', 'iso-1'], ['cyc-2']]);
  assert.ok(plan.conflicts.some((c) => c.a === 'cyc-1' && c.b === 'cyc-2' && c.kind === 'transitive-overlap'));
  assert.ok(plan.conflicts.some((c) => c.a === 'cyc-1' && c.b === 'cyc-2' && c.kind === 'common-impacted-test'));
  assert.equal(plan.conflicts.some((c) => c.a === 'iso-1' || c.b === 'iso-1'), false);
});

test('file collisions, registry collisions, common-test-only collisions, and priority preservation', () => {
  const graph: CiGraph = {
    files: ['packages/x/a.ts', 'packages/x/b.ts', 'packages/x/c.ts', 'packages/x/d.ts'],
    tests: ['packages/x/ab.test.ts', 'packages/x/c.test.ts', 'packages/x/d.test.ts'],
    edges: [
      ['packages/x/ab.test.ts', 'packages/x/a.ts'],
      ['packages/x/ab.test.ts', 'packages/x/b.ts'],
      ['packages/x/c.test.ts', 'packages/x/c.ts'],
      ['packages/x/d.test.ts', 'packages/x/d.ts'],
    ],
  };

  // a conflicts with b via shared test; b conflicts with c via registry; c conflicts with d via file.
  const plan = planLanes(graph, [
    { id: 'p1', files: ['packages/x/a.ts'] },
    { id: 'p2', files: ['packages/x/b.ts'], registries: ['rules-registry'] },
    { id: 'p3', files: ['packages/x/c.ts'], registries: ['rules-registry'] },
    { id: 'p4', files: ['packages/x/c.ts'] },
  ]);

  // Input priority must never invert: p3 cannot jump ahead of p2, p4 cannot jump ahead of p3.
  assert.deepEqual(plan.lanes, [['p1'], ['p2'], ['p3'], ['p4']]);
  assert.ok(plan.conflicts.some((c) => c.a === 'p1' && c.b === 'p2' && c.kind === 'common-impacted-test'));
  assert.ok(plan.conflicts.some((c) => c.a === 'p2' && c.b === 'p3' && c.kind === 'registry-collision'));
  assert.ok(plan.conflicts.some((c) => c.a === 'p3' && c.b === 'p4' && c.kind === 'file-collision'));
});

test('global barrier isolates resolution-changing manifests, unknown paths, and graph gaps', () => {
  const graph: CiGraph = {
    files: [
      'package.json',
      'packages/a/mod.ts',
      'packages/b/mod.ts',
      'packages/c/mod.ts',
      'packages/d/mod.ts',
    ],
    tests: ['packages/a/mod.test.ts', 'packages/b/mod.test.ts', 'packages/c/mod.test.ts', 'packages/d/mod.test.ts'],
    edges: [
      ['packages/a/mod.test.ts', 'packages/a/mod.ts'],
      ['packages/b/mod.test.ts', 'packages/b/mod.ts'],
      ['packages/c/mod.test.ts', 'packages/c/mod.ts'],
      ['packages/d/mod.test.ts', 'packages/d/mod.ts'],
    ],
  };

  // Resolution-changing manifest creates a strict global barrier between before and after waves.
  const manifestPlan = planLanes(graph, [
    { id: 'pre-1', files: ['packages/a/mod.ts'] },
    { id: 'pre-2', files: ['packages/b/mod.ts'] },
    { id: 'manifest', files: ['package.json'] },
    { id: 'post-1', files: ['packages/c/mod.ts'] },
    { id: 'post-2', files: ['packages/d/mod.ts'] },
  ]);
  assert.deepEqual(manifestPlan.lanes, [['pre-1', 'pre-2'], ['manifest'], ['post-1', 'post-2']]);
  assert.equal(manifestPlan.barriers.length, 1);
  assert.equal(manifestPlan.barriers[0]?.kind, 'resolution-manifest');
  assert.ok(manifestPlan.conflicts.some((c) => c.kind === 'global-barrier' && c.b === 'manifest'));
  assert.ok(manifestPlan.conflicts.some((c) => c.kind === 'global-barrier' && c.a === 'manifest'));

  // Unknown path not in CiGraph triggers an unknown-path global barrier.
  const unknownPlan = planLanes(graph, [
    { id: 'known-a', files: ['packages/a/mod.ts'] },
    { id: 'mystery', files: ['packages/new/unindexed.ts'] },
    { id: 'known-b', files: ['packages/b/mod.ts'] },
  ]);
  assert.deepEqual(unknownPlan.lanes, [['known-a'], ['mystery'], ['known-b']]);
  assert.equal(unknownPlan.barriers[0]?.kind, 'unknown-path');
  assert.deepEqual(unknownPlan.barriers[0]?.items, ['packages/new/unindexed.ts']);

  // Graph gap (dangling edge endpoint absent from files/tests) serializes all changes as barriers.
  const gapGraph: CiGraph = {
    files: ['packages/a/mod.ts', 'packages/b/mod.ts'],
    tests: [],
    edges: [['packages/a/mod.ts', 'packages/ghost/missing.ts']],
  };
  const gapPlan = planLanes(gapGraph, [
    { id: 'g-1', files: ['packages/a/mod.ts'] },
    { id: 'g-2', files: ['packages/b/mod.ts'] },
  ]);
  assert.deepEqual(gapPlan.lanes, [['g-1'], ['g-2']]);
  assert.equal(gapPlan.barriers.every((b) => b.kind === 'graph-gap'), true);
  assert.ok(gapPlan.conflicts.some((c) => c.kind === 'global-barrier' && c.items.includes('packages/ghost/missing.ts')));

  // Resolution manifest matcher checks lockfiles and nested tsconfig variants.
  assert.equal(isResolutionManifest('pnpm-lock.yaml'), true);
  assert.equal(isResolutionManifest('packages/pkg/package.json'), true);
  assert.equal(isResolutionManifest('tsconfig.build.json'), true);
  assert.equal(isResolutionManifest('packages/a/mod.ts'), false);
});

test('determinism across repeated runs and validation of malformed and duplicate request IDs', () => {
  const graph: CiGraph = {
    files: ['packages/a/mod.ts', 'packages/b/mod.ts'],
    tests: [],
    edges: [],
  };

  const first = planLanes(graph, [
    { id: 'c1', files: ['packages/a/mod.ts', 'packages/a/mod.ts'], registries: ['r2', 'r1', 'r2'] },
    { id: 'c2', files: ['packages/b/mod.ts'], registries: ['r1'] },
  ]);
  const second = planLanes(graph, [
    { id: 'c1', files: ['packages/a/mod.ts'], registries: ['r1', 'r2'] },
    { id: 'c2', files: ['packages/b/mod.ts'], registries: ['r1'] },
  ]);
  assert.deepEqual(first, second);
  assert.deepEqual(planLanes(graph, []).lanes, []);

  // Duplicate request IDs rejected.
  assert.throws(
    () =>
      planLanes(graph, [
        { id: 'dup', files: ['packages/a/mod.ts'] },
        { id: 'dup', files: ['packages/b/mod.ts'] },
      ]),
    (err: unknown) => err instanceof LaneValidationError && /DUPLICATE_CHANGE_ID/.test(err.message),
  );

  // Malformed request IDs rejected (empty, whitespace-padded, control chars).
  for (const badId of ['', '   ', ' lead', 'trail ', 'bad\nid']) {
    assert.throws(
      () => planLanes(graph, [{ id: badId, files: ['packages/a/mod.ts'] }]),
      (err: unknown) => err instanceof LaneValidationError && /INVALID_ID/.test(err.message),
    );
  }

  // Malformed paths (traversal, absolute, empty) rejected.
  for (const badPath of ['', '../escape.ts', '/abs/path.ts', 'packages/a/bad\0.ts']) {
    assert.throws(
      () => planLanes(graph, [{ id: 'bad-file', files: [badPath] }]),
      (err: unknown) => err instanceof LaneValidationError && /INVALID_PATH/.test(err.message),
    );
  }

  // Runtime malformed graph/changes structures rejected cleanly.
  assert.throws(
    () => Reflect.apply(planLanes, undefined, [null, []]),
    (err: unknown) => err instanceof LaneValidationError && /INVALID_GRAPH/.test(err.message),
  );
  assert.throws(
    () => Reflect.apply(planLanes, undefined, [{ files: [], tests: [], edges: [['only-one']] }, []]),
    (err: unknown) => err instanceof LaneValidationError && /INVALID_GRAPH/.test(err.message),
  );
  assert.throws(
    () => Reflect.apply(planLanes, undefined, [graph, [{ id: 'bad-reg', files: ['packages/a/mod.ts'], registries: 'nope' }]]),
    (err: unknown) => err instanceof LaneValidationError && /INVALID_CHANGE/.test(err.message),
  );

  // Empty files+registries change becomes conservative graph-gap barrier rather than silently claiming parallel safety.
  const emptyChange = planLanes(graph, [
    { id: 'known', files: ['packages/a/mod.ts'] },
    { id: 'empty', files: [] },
  ]);
  assert.deepEqual(emptyChange.lanes, [['known'], ['empty']]);
  assert.equal(emptyChange.barriers[0]?.kind, 'graph-gap');
});

test('declared unresolved input is a barrier for changes to that target, undeclared endpoints still block all', () => {
  const graph: CiGraph = { files: ['a.ts', 'b.ts'], tests: [], edges: [['a.ts', 'missing.ts']], unresolvedInputs: ['missing.ts'] };
  const changes = ['a.ts', 'b.ts', 'missing.ts'].map(id => ({ id, files: [id] }));
  const result = planLanes(graph, changes);
  assert.deepEqual(result.lanes, [['a.ts', 'b.ts'], ['missing.ts']]);
  assert.deepEqual(result.barriers.map(b => b.kind), ['unknown-path']);
  assert.equal(planLanes({ ...graph, unresolvedInputs: [] }, changes).lanes.length, 3);
});
