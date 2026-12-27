// Tests for S2-07 dual-budget (CPU cores + cgroup-v2 RAM MEM_HEAVY) LPT job scheduler.
// Planted-bug tests verify: 6-core saturation (6/6 cores, not 4), RAM-rich 2-core overlap
// without starvation, exclusive strict solo execution, cgroup v2 memory ceiling & headroom caps,
// LPT long-pole-first ordering, deferred non-gating tails, and `siso ci schedule` CLI wiring.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../contract/contract.api.ts';
import { ciMain } from './cli.ts';
import {
  cgroupBytes, cgroupCpus, cgroupCurrentBytes, CORES_PER_SLOT, coresForJob,
  defaultHeavySlots, defaultMaxCores, defaultMaxJobs, detectHostResources,
  dispatchOrder, maxMemHeavyFor, planSchedule, runDualBudget,
  type HostResources,
} from './schedule.ts';

const GIB = 2 ** 30;
const tick = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

test('planted-bug S2-07 6-core saturation: fractional heavy slots saturate all 6 cores instead of idling at 4', async () => {
  assert.deepEqual(
    [1, 2, 4, 5, 6, 7, 8, 12, 16].map(defaultHeavySlots),
    [1, 1, 1, 1.25, 1.5, 1.75, 2, 3, 4],
  );
  assert.deepEqual([2, 4, 5, 6, 7, 8].map(defaultMaxCores), [4, 4, 5, 6, 7, 8]);

  const host6: HostResources = { cpus: 6, memBytes: 20 * GIB };
  const jobs = [
    { id: 'affected-tests', cores: 4, memHeavy: true },
    { id: 'typecheck', cores: 2, memHeavy: true },
    { id: 'knip', cores: 1, memHeavy: true },
    { id: 'ast-grep', cores: 1, memHeavy: false },
  ] as const;

  let peakCores = 0;
  const firstWave: string[] = [];
  let anyEnded = false;
  const out = await runDualBudget(
    jobs,
    async (job) => {
      if (!anyEnded) firstWave.push(job.id);
      await tick(15);
      anyEnded = true;
      return job.id;
    },
    {
      host: host6,
      kind: () => 'heavy',
      onStart: (_item, snap) => { peakCores = Math.max(peakCores, snap.heldCores); },
    },
  );

  // Kills the `Math.floor(6 / 4) * 4 === 4` underutilization bug: 4 + 2 = 6 cores run at t=0.
  assert.equal(peakCores, 6, '6-core slot must saturate all 6 cores, not idle 2 cores at 4');
  assert.deepEqual(firstWave, ['affected-tests', 'typecheck']);
  assert.deepEqual(out, ['affected-tests', 'typecheck', 'knip', 'ast-grep'], 'results stay in input order');

  // Verify 5, 6, 7, 8 core initial waves never exceed budget and fill exact fractional capacity.
  for (const cpus of [4, 5, 6, 7, 8]) {
    const wave: string[] = [];
    let ended = false;
    await runDualBudget(
      jobs,
      async (job) => {
        if (!ended) wave.push(job.id);
        await Promise.resolve();
        ended = true;
        return job.id;
      },
      { host: { cpus, memBytes: 20 * GIB }, kind: () => 'heavy' },
    );
    const expected = cpus === 4
      ? ['affected-tests']
      : cpus === 5
        ? ['affected-tests', 'knip']
        : cpus === 6
          ? ['affected-tests', 'typecheck']
          : cpus === 7
            ? ['affected-tests', 'typecheck', 'knip']
            : ['affected-tests', 'typecheck', 'knip', 'ast-grep'];
    assert.deepEqual(wave, expected, `cpus=${String(cpus)}`);
  }
});

test('planted-bug S2-07 RAM-rich 2-core slot overlaps static checks with a heavy test without starving, while low-RAM 2-core caps MEM_HEAVY', async () => {
  // RAM-rich 2-core slot: memBytes = 20 GiB -> maxMemHeavy = Infinity, 4-core heavy test capped to 2 credits.
  const rich2: HostResources = { cpus: 2, memBytes: 20 * GIB };
  assert.equal(maxMemHeavyFor(rich2), Number.POSITIVE_INFINITY);

  const items = [
    { id: 'affected-tests', cores: 4, memHeavy: true, kind: 'heavy' as const },
    { id: 'typecheck', cores: 2, memHeavy: true, kind: 'heavy' as const },
    { id: 'knip', cores: 1, memHeavy: true, kind: 'heavy' as const },
    { id: 'lint-fast', cores: 0, memHeavy: false, kind: 'light' as const },
  ];

  const liveRich = new Set<string>();
  const besideHeavyRich = new Set<string>();
  await runDualBudget(
    items,
    async (item) => {
      for (const other of liveRich) {
        if (item.id === 'affected-tests') besideHeavyRich.add(other);
        if (other === 'affected-tests') besideHeavyRich.add(item.id);
      }
      liveRich.add(item.id);
      await tick(item.id === 'affected-tests' ? 25 : 10);
      liveRich.delete(item.id);
      return item.id;
    },
    { host: rich2, kind: (j) => j.kind },
  );
  assert.ok(besideHeavyRich.has('typecheck'), 'RAM-rich 2-core slot must overlap static typecheck beside affected-tests');
  assert.ok(besideHeavyRich.has('lint-fast'), 'light check overlaps without starving');

  // RAM-constrained 2-core slot (6 GiB <= 7.5 GiB): maxMemHeavy === 1 -> typecheck MUST NOT overlap affected-tests!
  const tight2: HostResources = { cpus: 2, memBytes: 6 * GIB };
  assert.equal(maxMemHeavyFor(tight2), 1);
  let peakMemTight = 0;
  let lightBesideHeavyTight = false;
  const liveTight = new Set<string>();
  await runDualBudget(
    items,
    async (item) => {
      liveTight.add(item.id);
      if (liveTight.has('affected-tests') && liveTight.has('lint-fast')) lightBesideHeavyTight = true;
      await tick(item.id === 'affected-tests' ? 20 : 8);
      liveTight.delete(item.id);
      return item.id;
    },
    {
      host: tight2,
      kind: (j) => j.kind,
      onStart: (_item, snap) => { peakMemTight = Math.max(peakMemTight, snap.memInFlight); },
    },
  );
  assert.equal(peakMemTight, 1, 'low-RAM 2-core slot must cap MEM_HEAVY concurrency to 1');
  assert.equal(lightBesideHeavyTight, true, '0-core light non-MEM_HEAVY check still fills idle job slot');
});

test('planted-bug S2-07 exclusive job never overlaps any other job (neither heavy nor light)', async () => {
  const host: HostResources = { cpus: 12, memBytes: 32 * GIB };
  const jobs = [
    { id: 'heavy-a', cores: 4, kind: 'heavy' as const, weight: 50 },
    { id: 'light-1', cores: 0, kind: 'light' as const, weight: 10 },
    { id: 'timed-exclusive', cores: 4, kind: 'exclusive' as const, weight: 30 },
    { id: 'light-2', cores: 0, kind: 'light' as const, weight: 10 },
    { id: 'heavy-b', cores: 2, kind: 'heavy' as const, weight: 20 },
  ];

  // Case 1: exclusive appears mid-batch after heavy-a/light-1 have started.
  const active = new Set<string>();
  let exclusiveOverlap: string[] = [];
  let exclusiveRanAlone = false;
  await runDualBudget(
    jobs,
    async (job) => {
      if (job.kind === 'exclusive') {
        exclusiveOverlap = [...active];
        exclusiveRanAlone = active.size === 0;
      } else if (active.has('timed-exclusive')) {
        exclusiveOverlap.push(job.id);
      }
      active.add(job.id);
      await tick(job.kind === 'exclusive' ? 20 : 10);
      if (job.kind === 'exclusive' && active.size !== 1) {
        exclusiveOverlap.push(...[...active].filter((x) => x !== job.id));
      }
      active.delete(job.id);
      return job.id;
    },
    { host, kind: (j) => j.kind, weight: (j) => j.weight },
  );
  assert.equal(exclusiveRanAlone, true, 'exclusive job must start only when 0 other jobs are running');
  assert.deepEqual(exclusiveOverlap, [], 'exclusive job must never overlap any heavy or light job');

  // Case 2: exclusive has highest weight -> runs first at t=0 completely alone.
  const firstActive = new Set<string>();
  const startedBesideExclusive: string[] = [];
  await runDualBudget(
    jobs.map((j) => (j.id === 'timed-exclusive' ? { ...j, weight: 999 } : j)),
    async (job) => {
      if (firstActive.has('timed-exclusive')) startedBesideExclusive.push(job.id);
      if (job.id === 'timed-exclusive' && firstActive.size > 0) startedBesideExclusive.push(...firstActive);
      firstActive.add(job.id);
      await tick(12);
      firstActive.delete(job.id);
      return job.id;
    },
    { host, kind: (j) => j.kind, weight: (j) => j.weight },
  );
  assert.deepEqual(startedBesideExclusive, [], 'no job may launch while exclusive is running');
});

test('planted-bug S2-07 cgroup v2 cpu.max, memory.max & memory.current ceilings cap MEM_HEAVY concurrency cleanly', async () => {
  assert.equal(cgroupCpus('200000 100000'), 2);
  assert.equal(cgroupCpus('150000 100000'), 2, 'fractional quota rounds up');
  assert.equal(cgroupCpus('max 100000'), null);
  assert.equal(cgroupCpus('0 100000'), null);
  assert.equal(cgroupBytes('8589934592\n'), 8 * GIB);
  assert.equal(cgroupBytes('max\n'), null);
  assert.equal(cgroupCurrentBytes('0\n'), 0);
  assert.equal(cgroupCurrentBytes('1048576\n'), 1024 * 1024);
  assert.equal(cgroupCurrentBytes('-5'), null);

  // Ancestor slice sets memory.max=16 GiB & memory.current=1 GiB (15 GiB headroom -> maxMemHeavy=2),
  // leaf sets cpu.max=6 cores -> detectHostResources merges tightest limits cleanly.
  const mockFs = (files: Readonly<Record<string, string>>): ((p: string) => string | null) =>
    (p) => files[p] ?? null;

  const healthyCg = detectHostResources({
    availableParallelism: () => 32,
    totalmem: () => 64 * GIB,
    readFile: mockFs({
      '/proc/self/cgroup': '0::/ci.slice/worker-1.scope\n',
      '/sys/fs/cgroup/ci.slice/memory.max': String(16 * GIB),
      '/sys/fs/cgroup/ci.slice/memory.current': String(GIB),
      '/sys/fs/cgroup/ci.slice/worker-1.scope/cpu.max': '600000 100000\n',
      '/sys/fs/cgroup/ci.slice/worker-1.scope/memory.max': 'max\n',
      '/sys/fs/cgroup/ci.slice/worker-1.scope/memory.current': String(10 * 1024 * 1024),
    }),
  });
  assert.equal(healthyCg.cpus, 6);
  assert.equal(healthyCg.memBytes, 16 * GIB);
  assert.equal(healthyCg.memCurrentBytes, GIB);
  assert.equal(healthyCg.memHeadroomBytes, 15 * GIB);
  assert.equal(maxMemHeavyFor(healthyCg), 2);

  // Under cgroup memory pressure (memory.current = 10 GiB of 16 GiB -> 6 GiB headroom <= 7.5 GiB) -> caps MEM_HEAVY to 1!
  const pressuredCg = detectHostResources({
    availableParallelism: () => 32,
    totalmem: () => 64 * GIB,
    readFile: mockFs({
      '/proc/self/cgroup': '0::/ci.slice/worker-1.scope\n',
      '/sys/fs/cgroup/ci.slice/memory.max': String(16 * GIB),
      '/sys/fs/cgroup/ci.slice/memory.current': String(10 * GIB),
      '/sys/fs/cgroup/ci.slice/worker-1.scope/cpu.max': '800000 100000\n',
    }),
  });
  assert.equal(pressuredCg.memHeadroomBytes, 6 * GIB);
  assert.equal(maxMemHeavyFor(pressuredCg), 1, 'cgroup memory.current headroom <= 7.5 GiB must cap MEM_HEAVY to 1');

  // Verify runDualBudget enforces the cgroup MEM_HEAVY cap even when 8 CPU cores are free.
  const heavySet = [
    { id: 'typecheck', cores: 2, memHeavy: true },
    { id: 'knip', cores: 1, memHeavy: true },
    { id: 'gates', cores: 2, memHeavy: true },
    { id: 'ast-grep', cores: 1, memHeavy: false },
  ];
  let peakMemPressured = 0;
  let peakMemHealthy = 0;
  await runDualBudget(heavySet, async (j) => { await tick(12); return j.id; }, {
    host: pressuredCg,
    kind: () => 'heavy',
    onStart: (_item, snap) => { peakMemPressured = Math.max(peakMemPressured, snap.memInFlight); },
  });
  await runDualBudget(heavySet, async (j) => { await tick(12); return j.id; }, {
    host: healthyCg,
    kind: () => 'heavy',
    onStart: (_item, snap) => { peakMemHealthy = Math.max(peakMemHealthy, snap.memInFlight); },
  });
  assert.equal(peakMemPressured, 1, 'pressured cgroup must run at most 1 MEM_HEAVY check at once');
  assert.equal(peakMemHealthy, 2, '16 GiB cgroup must run at most 2 MEM_HEAVY checks at once');

  // Memory class table checks (<=7.5 -> 1, <=16.5 -> 2, >16.5 -> Infinity).
  assert.deepEqual([
    { cpus: 2, memBytes: 7 * GIB },
    { cpus: 4, memBytes: 6.8 * GIB },
    { cpus: 2, memBytes: 64 * GIB },
    { cpus: 8, memBytes: 15.3 * GIB },
    { cpus: 4, memBytes: 16 * GIB },
    { cpus: 16, memBytes: 32 * GIB },
  ].map(maxMemHeavyFor), [1, 1, Number.POSITIVE_INFINITY, 2, 2, Number.POSITIVE_INFINITY]);
  assert.equal(defaultMaxJobs({ cpus: 8, memBytes: 32 * GIB }), 8);
  assert.equal(defaultMaxJobs({ cpus: 8, memBytes: 15 * GIB }), 4);
  assert.equal(defaultMaxJobs({ cpus: 6, memBytes: 32 * GIB }), 4);
  assert.equal(coresForJob({ id: 'typecheck' }, 'heavy', 6), 2);
  assert.equal(coresForJob({ id: 'unknown-heavy' }, 'heavy', 6), CORES_PER_SLOT);
  assert.equal(coresForJob({ id: 'x' }, 'exclusive', 6), 6);
  assert.equal(coresForJob({ id: 'x' }, 'light', 6), 0);
});

test('LPT ordering launches long poles first and deferred non-gating tails wait until all gating jobs complete', async () => {
  const jobs = [
    { id: 'short-1', cores: 4, ms: 8, deferred: false },
    { id: 'short-2', cores: 4, ms: 10, deferred: false },
    { id: 'long-pole', cores: 4, ms: 45, deferred: false },
    { id: 'deferred-tail', cores: 1, ms: 5, deferred: true },
  ];

  const order = dispatchOrder(jobs, { kind: () => 'heavy', weight: (j) => j.ms, deferred: (j) => j.deferred });
  assert.deepEqual(order.map((i) => jobs[i]?.id), ['long-pole', 'short-2', 'short-1', 'deferred-tail']);

  const started: string[] = [];
  const ended: string[] = [];
  let gatingDoneWhenDeferredStarted = 0;
  let gatingDone = 0;
  const results = await runDualBudget(
    jobs,
    async (job) => {
      started.push(job.id);
      if (job.deferred) gatingDoneWhenDeferredStarted = gatingDone;
      await tick(job.ms);
      if (!job.deferred) gatingDone++;
      ended.push(job.id);
      return job.id;
    },
    {
      host: { cpus: 8, memBytes: 32 * GIB },
      kind: () => 'heavy',
      weight: (j) => j.ms,
      deferred: (j) => j.deferred,
    },
  );

  assert.equal(started[0], 'long-pole', 'LPT launches long pole at t=0');
  assert.equal(gatingDoneWhenDeferredStarted, 3, 'deferred job must wait until all 3 gating jobs finish');
  assert.equal(ended.at(-1), 'deferred-tail');
  assert.deepEqual(results, ['short-1', 'short-2', 'long-pole', 'deferred-tail'], 'results returned in input order');

  // Empty list resolves cleanly; failing job rejects cleanly.
  assert.deepEqual(await runDualBudget([], async () => 1), []);
  await assert.rejects(
    () => runDualBudget([{ id: 'boom' }], async () => { throw new Error('boom-err'); }),
    /boom-err/,
  );

  // planSchedule emits deterministic dry-run plan.
  const plan = planSchedule(jobs, {
    host: { cpus: 6, memBytes: 20 * GIB },
    kind: () => 'heavy',
    weight: (j) => j.ms,
    deferred: (j) => j.deferred,
  });
  assert.equal(plan.maxCores, 6);
  assert.equal(plan.maxMemHeavy, null);
  assert.equal(plan.order[0]?.id, 'long-pole');
  assert.equal(plan.order.at(-1)?.deferred, true);
});

test('siso ci schedule CLI exposes inspect, plan, run, and help cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-schedule-cli-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const capture = async (argv: readonly string[]) => {
    let out = '', err = '';
    const code = await ciMain(['schedule', ...argv], {
      repo: dir,
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
    });
    return { code, out, err };
  };

  assert.equal((await capture(['--help'])).code, 0);
  assert.equal((await capture(['unknown'])).code, 2);

  const insp = await capture(['inspect', '--cpus', '6', '--mem-gib', '20']);
  assert.equal(insp.code, 0, insp.err);
  const inspDoc = Object(parseJson(insp.out));
  assert.equal(Reflect.get(inspDoc, 'maxCores'), 6);
  assert.equal(Reflect.get(inspDoc, 'heavySlots'), 1.5);
  assert.equal(Reflect.get(inspDoc, 'maxMemHeavy'), null);

  const specPath = join(dir, 'jobs.json');
  writeFileSync(specPath, JSON.stringify([
    { id: 'fast-a', cmd: `${process.execPath} -e "process.exit(0)"`, cores: 2, weightMs: 10 },
    { id: 'slow-b', cmd: `${process.execPath} -e "process.exit(0)"`, cores: 4, weightMs: 50 },
    { id: 'tail-c', cmd: `${process.execPath} -e "process.exit(0)"`, cores: 1, deferred: true, weightMs: 5 },
  ]));
  const planRes = await capture(['plan', '--spec', specPath, '--cpus', '6', '--mem-gib', '20']);
  assert.equal(planRes.code, 0, planRes.err);
  const planOrder = Reflect.get(Object(parseJson(planRes.out)), 'order') as { id: string }[];
  assert.deepEqual(planOrder.map((x) => x.id), ['slow-b', 'fast-a', 'tail-c']);

  const runOk = await capture(['run', '--spec', specPath, '--cpus', '6', '--mem-gib', '20', '--json']);
  assert.equal(runOk.code, 0, runOk.err);
  assert.equal(Reflect.get(Object(parseJson(runOk.out)), 'ok'), true);

  const failSpec = join(dir, 'fail.json');
  writeFileSync(failSpec, JSON.stringify([
    { id: 'bad', cmd: `${process.execPath} -e "process.exit(1)"`, cores: 1 },
  ]));
  const runBad = await capture(['run', '--spec', failSpec]);
  assert.equal(runBad.code, 1);
  assert.match(runBad.out, /RED/);
});
