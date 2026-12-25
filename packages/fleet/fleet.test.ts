import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkOrWriteRepoMap, globsOverlap, guardHeavySuiteRam, type LeafScope, matchesAnyGlob, readAvailableRamBytes, validateNewLeafScope } from './index.ts';
import { checkDispatchPreflight, shellQuote } from './dispatch-preflight.ts';

test('leaf scope rejects two patterns that both own fleet.test.ts', () => {
  const tests = 'packages/fleet/f*.test.ts', fleet = 'packages/fleet/fleet*.ts';
  const file = 'packages/fleet/fleet.test.ts';
  assert.ok(matchesAnyGlob(file, [tests]));
  assert.ok(matchesAnyGlob(file, [fleet]));
  assert.ok(globsOverlap(tests, fleet));
  assert.ok(globsOverlap(fleet, tests));

  const active: LeafScope = {
    schema: 'siso.leaf-scope/1', lane: 'tests', branch: 'tests', worktree: 'tests', createdAt: '2026-01-01T00:00:00Z',
    deliverables: 1, maxFiles: 1, effort: 'low', oneWayDoor: false, ownedGlobs: [tests],
  };
  const candidate = { ...active, lane: 'fleet', branch: 'fleet', worktree: 'fleet', ownedGlobs: [fleet] };
  assert.deepEqual(validateNewLeafScope(candidate, [active]).map((v) => v.code), ['OVERLAPPING_SCOPE']);
});

test('SCAR-002 leaf scope: mega-scopes, high effort for mechanical work, scratch folders and paths outside the repo are refused by name', () => {
  const good = { lane: 'lane', branch: 'b', worktree: 'w', deliverables: 1, maxFiles: 12, effort: 'medium', oneWayDoor: false,
    ownedGlobs: ['packages/b/**'] } as const;
  const refused = (more: Partial<Omit<LeafScope, 'schema' | 'createdAt'>>, active: readonly LeafScope[] = []): readonly string[] =>
    validateNewLeafScope({ ...good, ...more }, active).map((v) => v.code);
  assert.deepEqual(refused({}), []);
  assert.deepEqual(refused({ deliverables: 3 }), ['MEGA_SCOPE_DELIVERABLES']);
  assert.deepEqual(refused({ maxFiles: 13 }), ['MEGA_SCOPE_FILES']);
  assert.deepEqual(refused({ effort: 'high' }), ['HIGH_EFFORT_MECHANICAL']);
  assert.deepEqual(refused({ effort: 'high', oneWayDoor: true }), []);
  assert.deepEqual(refused({ ownedGlobs: [] }), ['EMPTY_SCOPE']);
  for (const glob of ['_data/scratch/foo/**', '/etc/**', 'packages/../../x']) {
    assert.deepEqual(refused({ ownedGlobs: [glob] }), ['INVALID_OR_SCRATCH_GLOB'], glob);
  }
  const active: LeafScope = { ...good, schema: 'siso.leaf-scope/1', createdAt: '2026-01-01T00:00:00Z' };
  assert.deepEqual(refused({ ownedGlobs: ['packages/c/**'] }, [active]), ['DUPLICATE_LANE']);
});

test('globsOverlap finds crossing wildcards and keeps existing conservative reservations in either order', () => {
  for (const [a, b] of [
    ['./src\\a*.spec.ts', 'src/abc*.ts'],
    ['src/a?c.ts', 'src/ab?.ts'],
    ['src/a*b.ts', 'src/ab.?s'],
    ['src/a*b*c.ts', 'src/ab*d*.ts'],
    ['src/a**/unit.ts', 'src/abc/x/*.ts'],
    ['*.ts', 'README.md'],
    ['src/a*.ts', 'src/a*.md'],
    ['src/[a].ts', 'src/[b].ts'],
    ['src/*.ts', 'src/sub/*.md'],
  ] as const) {
    assert.ok(globsOverlap(a, b), `${a} vs ${b}`);
    assert.ok(globsOverlap(b, a), `${b} vs ${a}`);
  }
});

test('globsOverlap leaves disjoint names available even when prefixes or extensions agree', () => {
  for (const [a, b] of [
    ['src/f*.test.ts', 'src/fleet*.spec.ts'],
    ['src/f*.ts', 'src/g*.ts'],
    ['src/f*.ts', 'src/fleet*.js'],
    ['src/f?x*.ts', 'src/foo*.ts'],
    ['src/f?.ts', 'src/fleet*.ts'],
    ['src/a*/unit.ts', 'src/abc/x/*.ts'],
    ['src/fleet.ts', 'src/fleet.test.ts'],
  ] as const) {
    assert.equal(globsOverlap(a, b), false, `${a} vs ${b}`);
    assert.equal(globsOverlap(b, a), false, `${b} vs ${a}`);
  }
});

test('file matching treats the path literally and keeps wildcard directory boundaries', () => {
  assert.equal(matchesAnyGlob('src/f*.ts', ['src/fleet*.ts']), false);
  assert.equal(matchesAnyGlob('src/a/b.ts', ['src/a?b.ts']), false);
  assert.equal(matchesAnyGlob('src/a/b.ts', ['src/a*.ts']), false);
  assert.ok(matchesAnyGlob('./src\\a\\b.ts', ['src/a**.ts']));
  assert.equal(matchesAnyGlob('src/f.ts', ['src/[f].ts']), false);
});

test('leaf RAM: the tighter of worker and host headroom decides, even on a large host', (t) => {
  const gib = 1024 ** 3;
  let worker = 2 * gib;
  t.mock.method(os, 'freemem', () => 8 * gib);
  const probe = t.mock.method(process, 'availableMemory', () => worker);
  const limited = guardHeavySuiteRam();
  assert.equal(limited.availableBytes, 2 * gib);
  assert.equal(limited.ok, false);
  assert.match(limited.message, /2\.00 GiB available, 6\.0 GiB required/);
  worker = 12 * gib;
  assert.equal(guardHeavySuiteRam().availableBytes, 8 * gib);
  worker = Number.POSITIVE_INFINITY;
  assert.ok(Number.isNaN(readAvailableRamBytes()));
  assert.equal(guardHeavySuiteRam().ok, false);
  probe.mock.mockImplementation(() => { throw new Error('unavailable'); });
  assert.ok(Number.isNaN(readAvailableRamBytes()));
  assert.equal(guardHeavySuiteRam().ok, false);
});

test('leaf RAM: malformed readings and requirements cannot authorize a suite', () => {
  const min = 6 * 1024 ** 3;
  for (const invalid of [NaN, Infinity, -1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(guardHeavySuiteRam(invalid, min).ok, false);
    assert.equal(guardHeavySuiteRam(min, invalid).ok, false);
  }
  assert.equal(guardHeavySuiteRam(min - 1).ok, false);
  assert.match(guardHeavySuiteRam(0, min).message, /0\.00 GiB available/);
  assert.equal(guardHeavySuiteRam(min).ok, true);
});

test('SCAR-004 map-gen: writes deterministic REPO-MAP.md and fails --check immediately on drift', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-mapgen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'packages/alpha'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo-os', version: '1.0.0', scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'packages/alpha/index.ts'), '// Alpha domain engine\nexport const x = 1;\n');

  assert.equal(checkOrWriteRepoMap(dir, 'check').ok, false);
  const w = checkOrWriteRepoMap(dir, 'write');
  assert.equal(w.ok, true);
  assert.match(readFileSync(w.path, 'utf8'), /packages\/alpha\/index\.ts/);
  assert.ok(w.bytes > 100 && w.bytes < 4096);
  assert.equal(checkOrWriteRepoMap(dir, 'check').ok, true);

  mkdirSync(join(dir, 'packages/beta'), { recursive: true });
  writeFileSync(join(dir, 'packages/beta/index.ts'), '// Beta added\nexport const y = 2;\n');
  assert.equal(checkOrWriteRepoMap(dir, 'check').ok, false);
});

const READY = () => ({ status: 0, stdout: '{"data":{"decision":"ready","reasons":[]}}' });

test('SCAR-001 dispatch-preflight: hard-refuses blind remote dispatch, scratch double-work, missing bins, and forbidden model/seat pairs', () => {
  const blind = checkDispatchPreflight({
    targetHost: 'remote-box',
    model: 'model-high-cost',
    requiredPaths: ['/Users/user/Projects/siso-bedrock'],
    requiredBins: ['git', 'node'],
    briefText: 'Audit siso-bedrock on reserved-seat and build packages/foo inside _data/scratch/tmp',
    forbiddenPairs: [{ modelPattern: /high-cost/i, seatPattern: /reserved-seat/i, reason: 'do not burn reserved-seat on high-cost' }],
    capacityProbe: READY,
    pathExists: () => false,
    binExists: (b) => b === 'git',
  });
  assert.equal(blind.ok, false);
  const codes = new Set(blind.issues.map((i) => i.code));
  assert.ok(codes.has('TARGET_PATH_MISSING_ON_HOST'));
  assert.ok(codes.has('REQUIRED_BIN_MISSING'));
  assert.ok(codes.has('SCRATCH_DOUBLE_WORK_REFUSED'));
  assert.ok(codes.has('FORBIDDEN_MODEL_SEAT_PAIR'));

  const clean = checkDispatchPreflight({
    targetHost: 'remote-box',
    model: 'model-standard',
    requiredPaths: ['/Users/user/Projects/siso-bedrock'],
    requiredBins: ['git', 'node'],
    expectedHead: { repoPath: '/Users/user/Projects/siso-bedrock', shaPrefix: 'abc1234' },
    briefText: 'Edit packages/fleet in disjoint worktree',
    capacityProbe: READY,
    pathExists: () => true,
    binExists: () => true,
    readHeadSha: () => 'abc1234deadbeef',
  });
  assert.equal(clean.ok, true);

  assert.equal(shellQuote("a'b $(id) `rm`"), "'a'\\''b $(id) `rm`'");
  const staleHead = checkDispatchPreflight({
    targetHost: 'remote-box',
    model: 'model-standard',
    requiredPaths: ['/Users/user/Projects/siso-bedrock'],
    expectedHead: { repoPath: '/Users/user/Projects/siso-bedrock', shaPrefix: 'abc1234' },
    briefText: 'Edit packages/fleet in disjoint worktree',
    capacityProbe: READY,
    pathExists: () => true,
    binExists: () => true,
    readHeadSha: () => '9999999deadbeef',
  });
  assert.equal(staleHead.ok, false);
  assert.ok(staleHead.issues.some((i) => i.code === 'TARGET_HEAD_SHA_MISMATCH'));
});

test('dispatch preflight: a held host refuses by default, allowOverFloor is the only override, and local_only tenants never reach an off-host sink', () => {
  const held = { status: 3, stdout: '{"data":{"decision":"defer","reasons":["disk-floor"]}}' };
  const seen: string[][] = [];
  const probe = (argv: readonly string[]) => {
    seen.push([...argv]);
    return held;
  };
  const base = { targetHost: 'local', model: 'worker', briefText: 'recover disk', requiredPaths: ['/'], capacityProbe: probe };
  const refused = checkDispatchPreflight(base);
  assert.deepEqual(refused.issues.map((i) => [i.code, i.reasons]), [['CAPACITY_HOLD', ['disk-floor']]]);
  assert.deepEqual(seen[0]?.slice(0, 2), ['siso-disk', 'capacity']);
  const plain = checkDispatchPreflight({ ...base, capacityProbe: () => ({ status: 3, stdout: '{}' }) });
  assert.equal(plain.issues[0]?.message, 'Reduce concurrency or defer. Recheck disk and RAM on local.');
  const blind = { ...base, requiredPaths: [] };
  assert.deepEqual(checkDispatchPreflight(blind).issues.map((i) => i.code), ['BLIND_DISPATCH_NO_PATHS']);
  const budget = { jobs: 1, diskGiB: 1, ramGiB: 1 };
  assert.deepEqual(checkDispatchPreflight({ ...blind, capacity: budget }).issues.map((i) => i.code), ['CAPACITY_INVALID', 'BLIND_DISPATCH_NO_PATHS']);
  assert.equal(checkDispatchPreflight({ ...base, allowOverFloor: true }).ok, true);
  assert.equal(seen.length, 1, 'allowOverFloor never runs the capacity tool');

  const ready = { ...base, capacityProbe: READY };
  const tenant = { id: 'tenant-vn', residency: 'local_only' } as const;
  for (const location of ['cloud', 'unknown'] as const) {
    const refusedSink = checkDispatchPreflight({ ...ready, tenant, offloadSink: { host: 'gcp-spot-box', location } as never });
    assert.deepEqual(refusedSink.issues.map((i) => i.code), ['TENANT_LOCAL_ONLY_CLOUD_SINK']);
    assert.match(refusedSink.issues[0]?.message ?? '', /tenant "tenant-vn" is local_only \(Vietnam PDPL.*"gcp-spot-box"/);
  }
  assert.equal(checkDispatchPreflight({ ...ready, tenant, offloadSink: { host: 'localhost', location: 'on_host' } }).ok, true);
  const gcp = { host: 'gcp', location: 'cloud' } as const;
  assert.equal(checkDispatchPreflight({ ...ready, tenant: { id: 'acme', residency: 'cloud_ok' }, offloadSink: gcp }).ok, true);
  const unknown = { id: 'x', residency: 'bogus' as never };
  assert.equal(checkDispatchPreflight({ ...ready, tenant: unknown, offloadSink: gcp }).ok, false, 'an unknown residency is local_only');
  assert.equal(checkDispatchPreflight({ ...ready, allowOverFloor: true, tenant, offloadSink: gcp }).ok, false, 'no emergency override of the tenant wall');
});
