// loop-room-guard tests: pure ballast math, real temp-dir `.held-back` materialize/shrink/delete
// lifecycle, fail-closed reserve guard on overcommit, and symlink/traversal refusal.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  applyLoopRoomGuard,
  assertLoopRoomAdmissible,
  DEFAULT_LOOP_RESERVE_BYTES,
  DEFAULT_SHRINK_DEADBAND_BYTES,
  DEFAULT_SHRINK_HYSTERESIS_BYTES,
  isSameFilesystem,
  LOOP_BALLAST_FILENAME,
  LoopRoomGuardError,
  planLoopRoomGuard,
} from './loop-room-guard.ts';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const workRoot = mkdtempSync(join(tmpdir(), 'siso-loop-room-'));
after(() => rmSync(workRoot, { recursive: true, force: true }));

function makeCaseDir(name: string): string {
  const dir = join(workRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('PLANTED: planLoopRoomGuard computes exact ballast under tighter backing disk and defaults to 8 GiB reserve', () => {
  assert.equal(DEFAULT_LOOP_RESERVE_BYTES, 8 * GIB);

  // Sparse 60 GiB loop reporting 35 GiB avail on a backing disk with only 20 GiB free -> ceiling is 12 GiB
  const tighten = planLoopRoomGuard({
    backingFreeBytes: 20 * GIB,
    loopAvailBytes: 35 * GIB,
    currentHeldBytes: 0,
  });
  assert.equal(tighten.reserveBytes, 8 * GIB);
  assert.equal(tighten.safeLoopCeilingBytes, 12 * GIB);
  assert.equal(tighten.overcommitBytes, 23 * GIB);
  assert.equal(tighten.targetHeldBytes, 23 * GIB);
  assert.equal(tighten.deltaBytes, 23 * GIB);
  assert.equal(tighten.projectedLoopAvailBytes, 12 * GIB);
  assert.equal(tighten.action, 'grow');
  assert.equal(tighten.admitSafe, true);
  assert.equal(tighten.refusalReason, null);

  // Steady state at exact ceiling keeps ballast unchanged
  const steady = planLoopRoomGuard({
    backingFreeBytes: 20 * GIB,
    loopAvailBytes: 12 * GIB,
    currentHeldBytes: 23 * GIB,
  });
  assert.equal(steady.action, 'keep');
  assert.equal(steady.targetHeldBytes, 23 * GIB);
  assert.equal(steady.deltaBytes, 0);
  assert.equal(steady.admitSafe, true);
});

test('PLANTED: planLoopRoomGuard shrinks/removes ballast on recovery, honors hysteresis, and never goes negative', () => {
  // Partial recovery: backing frees up +6 GiB -> ballast shrinks by exact 6 GiB
  const partial = planLoopRoomGuard({
    backingFreeBytes: 26 * GIB,
    loopAvailBytes: 12 * GIB,
    reserveBytes: 8 * GIB,
    currentHeldBytes: 23 * GIB,
  });
  assert.equal(partial.action, 'shrink');
  assert.equal(partial.targetHeldBytes, 17 * GIB);
  assert.equal(partial.deltaBytes, -6 * GIB);
  assert.equal(partial.projectedLoopAvailBytes, 18 * GIB);
  assert.equal(partial.admitSafe, true);

  // Full recovery: backing has 60 GiB free -> ballast drops to 0 (remove), never negative
  const full = planLoopRoomGuard({
    backingFreeBytes: 60 * GIB,
    loopAvailBytes: 18 * GIB,
    reserveBytes: 8 * GIB,
    currentHeldBytes: 17 * GIB,
  });
  assert.equal(full.action, 'remove');
  assert.equal(full.targetHeldBytes, 0);
  assert.equal(full.deltaBytes, -17 * GIB);
  assert.equal(full.projectedLoopAvailBytes, 35 * GIB);
  assert.equal(full.admitSafe, true);

  // Hysteresis anti-flap: 1.5 GiB excess <= 2 GiB deadband stays put; 4 GiB excess shrinks by (4 - 1) = 3 GiB
  const insideDeadband = planLoopRoomGuard({
    backingFreeBytes: 21.5 * GIB,
    loopAvailBytes: 12 * GIB,
    reserveBytes: 8 * GIB,
    currentHeldBytes: 10 * GIB,
    shrinkDeadbandBytes: DEFAULT_SHRINK_DEADBAND_BYTES,
    shrinkHysteresisBytes: DEFAULT_SHRINK_HYSTERESIS_BYTES,
  });
  assert.equal(insideDeadband.action, 'keep');
  assert.equal(insideDeadband.targetHeldBytes, 10 * GIB);

  const pastDeadband = planLoopRoomGuard({
    backingFreeBytes: 24 * GIB,
    loopAvailBytes: 12 * GIB,
    reserveBytes: 8 * GIB,
    currentHeldBytes: 10 * GIB,
    shrinkDeadbandBytes: DEFAULT_SHRINK_DEADBAND_BYTES,
    shrinkHysteresisBytes: DEFAULT_SHRINK_HYSTERESIS_BYTES,
  });
  assert.equal(pastDeadband.action, 'shrink');
  assert.equal(pastDeadband.targetHeldBytes, 7 * GIB);
  assert.equal(pastDeadband.projectedLoopAvailBytes, 15 * GIB);
});

test('PLANTED: planLoopRoomGuard triggers fail-closed reserve guard on severe overcommit and rejects invalid inputs', () => {
  // Backing free (5 GiB) is below reserve (8 GiB): clamps ballast to consume all loop avail and refuses admission
  const over = planLoopRoomGuard({
    backingFreeBytes: 5 * GIB,
    loopAvailBytes: 20 * GIB,
    reserveBytes: 8 * GIB,
    currentHeldBytes: 0,
  });
  assert.equal(over.safeLoopCeilingBytes, 0);
  assert.equal(over.targetHeldBytes, 20 * GIB);
  assert.equal(over.projectedLoopAvailBytes, 0);
  assert.equal(over.action, 'grow');
  assert.equal(over.admitSafe, false);
  assert.match(over.refusalReason ?? '', /BACKING_BELOW_RESERVE/);

  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => planLoopRoomGuard({ backingFreeBytes: bad, loopAvailBytes: 10 * GIB }),
      (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => planLoopRoomGuard({ backingFreeBytes: 10 * GIB, loopAvailBytes: bad }),
      (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () => planLoopRoomGuard({ backingFreeBytes: 10 * GIB, loopAvailBytes: 10 * GIB, reserveBytes: bad }),
      (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'INVALID_INPUT',
    );
  }
});

test('PLANTED: applyLoopRoomGuard materializes, shrinks, and deletes real .held-back safely inside loopMountDir', () => {
  const mountDir = makeCaseDir('apply-lifecycle');
  const ballastPath = join(mountDir, LOOP_BALLAST_FILENAME);

  // Dry run does not create `.held-back`
  const dry = applyLoopRoomGuard(mountDir, 20 * MIB, {
    loopAvailBytes: 30 * MIB,
    reserveBytes: 8 * MIB,
    dryRun: true,
  });
  assert.equal(dry.applied, false);
  assert.equal(dry.plan.action, 'grow');
  assert.equal(dry.plan.targetHeldBytes, 18 * MIB);
  assert.equal(existsSync(ballastPath), false);

  // Step 1: Backing tighter (20 MiB) than loop avail (30 MiB) with 8 MiB reserve -> creates exact 18 MiB `.held-back`
  const grew = applyLoopRoomGuard(mountDir, 20 * MIB, {
    loopAvailBytes: 30 * MIB,
    reserveBytes: 8 * MIB,
  });
  assert.equal(grew.applied, true);
  assert.equal(grew.admitSafe, true);
  assert.equal(grew.appliedHeldBytes, 18 * MIB);
  assert.equal(statSync(ballastPath).size, 18 * MIB);

  // Step 2: Steady state keeps exact file untouched
  const kept = applyLoopRoomGuard(mountDir, 20 * MIB, {
    loopAvailBytes: 12 * MIB,
    reserveBytes: 8 * MIB,
  });
  assert.equal(kept.applied, false);
  assert.equal(kept.plan.action, 'keep');
  assert.equal(kept.appliedHeldBytes, 18 * MIB);

  // Step 3: Backing recovers to 26 MiB -> shrinks ballast from 18 MiB to 12 MiB
  const shrunk = applyLoopRoomGuard(mountDir, 26 * MIB, {
    loopAvailBytes: 12 * MIB,
    reserveBytes: 8 * MIB,
  });
  assert.equal(shrunk.applied, true);
  assert.equal(shrunk.plan.action, 'shrink');
  assert.equal(shrunk.appliedHeldBytes, 12 * MIB);
  assert.equal(statSync(ballastPath).size, 12 * MIB);

  // Step 4: Backing recovers fully to 50 MiB -> deletes `.held-back` completely
  const removed = applyLoopRoomGuard(mountDir, 50 * MIB, {
    loopAvailBytes: 18 * MIB,
    reserveBytes: 8 * MIB,
  });
  assert.equal(removed.applied, true);
  assert.equal(removed.plan.action, 'remove');
  assert.equal(removed.appliedHeldBytes, 0);
  assert.equal(existsSync(ballastPath), false);
});

test('PLANTED: overcommit triggers fail-closed reserve guard AND still materializes protective ballast first', () => {
  const mountDir = makeCaseDir('overcommit-fail-closed');
  const ballastPath = join(mountDir, LOOP_BALLAST_FILENAME);

  // Backing free (4 MiB) < reserve (8 MiB) while loop claims 10 MiB avail
  assert.throws(
    () => assertLoopRoomAdmissible(mountDir, 4 * MIB, {
      loopAvailBytes: 10 * MIB,
      reserveBytes: 8 * MIB,
    }),
    (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'RESERVE_BREACHED',
  );
  // Even though admission threw fail-closed, protective ballast clamped loop avail to 0
  assert.equal(statSync(ballastPath).size, 10 * MIB);

  // Healthy admission passes and leaves no leftover probe files
  const okMount = makeCaseDir('healthy-admit');
  const ok = assertLoopRoomAdmissible(okMount, 20 * MIB, {
    loopAvailBytes: 15 * MIB,
    reserveBytes: 8 * MIB,
  });
  assert.equal(ok.admitSafe, true);
  assert.equal(ok.appliedHeldBytes, 3 * MIB);

  // Same-filesystem check succeeds on sibling directories and fails on empty input
  assert.equal(isSameFilesystem(mountDir, okMount), true);
  assert.throws(
    () => isSameFilesystem('', okMount),
    (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'INVALID_INPUT',
  );
});

test('PLANTED: applyLoopRoomGuard refuses symlinked ballast, symlinked mount, directory conflict, and traversal', () => {
  const root = makeCaseDir('security-refusals');
  const victim = join(root, 'outside-victim.txt');
  writeFileSync(victim, 'DO_NOT_TRUNCATE_ME');

  // Planted symlink at `<mount>/.held-back -> ../outside-victim.txt`
  const symlinkBallastMount = join(root, 'mount-symlink-ballast');
  mkdirSync(symlinkBallastMount, { recursive: true });
  symlinkSync(victim, join(symlinkBallastMount, LOOP_BALLAST_FILENAME));
  assert.throws(
    () => applyLoopRoomGuard(symlinkBallastMount, 10 * MIB, {
      loopAvailBytes: 20 * MIB,
      reserveBytes: 8 * MIB,
    }),
    (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'SYMLINK_REFUSED',
  );
  assert.equal(readFileSync(victim, 'utf8'), 'DO_NOT_TRUNCATE_ME', 'victim file must stay untouched');

  // Symlinked mount dir itself is refused
  const realMount = join(root, 'real-mount');
  const linkMount = join(root, 'link-mount');
  mkdirSync(realMount, { recursive: true });
  symlinkSync(realMount, linkMount, 'dir');
  assert.throws(
    () => applyLoopRoomGuard(linkMount, 20 * MIB, { loopAvailBytes: 30 * MIB, reserveBytes: 8 * MIB }),
    (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'SYMLINK_REFUSED',
  );

  // Directory at `.held-back` is refused
  const dirConflictMount = join(root, 'dir-conflict');
  mkdirSync(join(dirConflictMount, LOOP_BALLAST_FILENAME), { recursive: true });
  assert.throws(
    () => applyLoopRoomGuard(dirConflictMount, 20 * MIB, { loopAvailBytes: 30 * MIB, reserveBytes: 8 * MIB }),
    (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'BALLAST_NOT_REGULAR_FILE',
  );

  // Path traversal in mount dir is refused
  assert.throws(
    () => applyLoopRoomGuard(`${root}/real-mount/../other`, 20 * MIB, { loopAvailBytes: 10 * MIB, reserveBytes: 8 * MIB }),
    (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'PATH_TRAVERSAL_REFUSED',
  );

  // Read-only mount fails assertLoopRoomAdmissible with NOT_WRITABLE (when running non-root)
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roMount = join(root, 'ro-mount');
    mkdirSync(roMount, { recursive: true });
    chmodSync(roMount, 0o555);
    try {
      assert.throws(
        () => assertLoopRoomAdmissible(roMount, 20 * MIB, { loopAvailBytes: 10 * MIB, reserveBytes: 8 * MIB }),
        (err: unknown) => err instanceof LoopRoomGuardError && err.code === 'NOT_WRITABLE',
      );
    } finally {
      chmodSync(roMount, 0o755);
    }
  }
});
