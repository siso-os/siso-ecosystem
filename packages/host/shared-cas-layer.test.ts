// shared-cas-layer tests: real temp-dir verification of read-only `more/` symlink layering,
// immutable non-overwrite atomic hard-link merges, oldest-first prekey pruning, and fail-closed
// symlink/path-traversal refusals.
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  DEFAULT_MAX_PREKEY_FILES,
  DEFAULT_MIN_FREE_BYTES,
  DEFAULT_PREKEY_GRACE_MS,
  linkSharedCasReadLayer,
  mergeSlotCasAtomic,
  pruneDeadPrekeys,
  SHARED_CAS_READ_LINK,
  SharedCasError,
} from './shared-cas-layer.ts';

const workRoot = mkdtempSync(join(tmpdir(), 'siso-shared-cas-'));
after(() => rmSync(workRoot, { recursive: true, force: true }));

function makeCaseDir(name: string): string {
  const dir = join(workRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeAgedFile(filePath: string, content: string, epochSec: number): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content);
  utimesSync(filePath, epochSec, epochSec);
}

test('linkSharedCasReadLayer: creates, verifies, and atomically updates <slot>/more -> <shared>', () => {
  const root = makeCaseDir('link-layer');
  const sharedA = join(root, 'shared-a');
  const sharedB = join(root, 'shared-b');
  const slotCas = join(root, 'slot-1', 'cas');
  mkdirSync(join(sharedA, 'v2', 'pk1'), { recursive: true });
  mkdirSync(join(sharedB, 'v2', 'pk2'), { recursive: true });
  writeFileSync(join(sharedA, 'v2', 'pk1', 'entry.json'), '{"ok":true,"from":"A"}');
  writeFileSync(join(sharedB, 'v2', 'pk2', 'entry.json'), '{"ok":true,"from":"B"}');

  const created = linkSharedCasReadLayer(slotCas, sharedA);
  assert.equal(created.status, 'created');
  assert.equal(created.linkPath, join(realpathSync(slotCas), SHARED_CAS_READ_LINK));
  assert.equal(created.targetPath, realpathSync(sharedA));
  assert.ok(lstatSync(created.linkPath).isSymbolicLink());
  assert.equal(readFileSync(join(slotCas, 'more', 'v2', 'pk1', 'entry.json'), 'utf8'), '{"ok":true,"from":"A"}');

  // Idempotent re-verification
  const verified = linkSharedCasReadLayer(slotCas, sharedA);
  assert.equal(verified.status, 'verified');

  // Concurrent write in sharedA is visible immediately through slot/more without copying
  writeFileSync(join(sharedA, 'v2', 'pk1', 'live.json'), '{"live":1}');
  assert.equal(readFileSync(join(slotCas, 'more', 'v2', 'pk1', 'live.json'), 'utf8'), '{"live":1}');

  // Atomic retarget to sharedB leaves no temp symlinks behind
  const updated = linkSharedCasReadLayer(slotCas, sharedB);
  assert.equal(updated.status, 'updated');
  assert.equal(readFileSync(join(slotCas, 'more', 'v2', 'pk2', 'entry.json'), 'utf8'), '{"ok":true,"from":"B"}');
  assert.deepEqual(readdirSync(slotCas), ['more']);
});

test('PLANTED: linkSharedCasReadLayer refuses non-symlink conflict, self-link, missing shared, and traversal', () => {
  const root = makeCaseDir('link-refusals');
  const shared = join(root, 'shared');
  const slot = join(root, 'slot');
  mkdirSync(shared, { recursive: true });
  mkdirSync(join(slot, 'more'), { recursive: true });
  writeFileSync(join(slot, 'more', 'keep.txt'), 'precious');

  assert.throws(
    () => linkSharedCasReadLayer(slot, shared),
    (err: unknown) => err instanceof SharedCasError && err.code === 'LINK_TARGET_CONFLICT',
  );
  assert.equal(readFileSync(join(slot, 'more', 'keep.txt'), 'utf8'), 'precious', 'conflict dir must not be deleted');

  assert.throws(
    () => linkSharedCasReadLayer(shared, shared),
    (err: unknown) => err instanceof SharedCasError && err.code === 'SELF_TARGET_REFUSED',
  );
  assert.throws(
    () => linkSharedCasReadLayer(join(root, 'slot-2'), join(root, 'does-not-exist')),
    (err: unknown) => err instanceof SharedCasError && err.code === 'NOT_A_DIRECTORY',
  );
  assert.throws(
    () => linkSharedCasReadLayer(`${root}/slot-2/../escape`, shared),
    (err: unknown) => err instanceof SharedCasError && err.code === 'PATH_TRAVERSAL_REFUSED',
  );
});

test('PLANTED: mergeSlotCasAtomic hard-links new files, skips more/ & temps, and NEVER clobbers immutable CAS entries', () => {
  const root = makeCaseDir('merge-immutable');
  const shared = join(root, 'shared');
  const slot = join(root, 'slot');
  mkdirSync(join(shared, 'v2', 'pk-a'), { recursive: true });
  mkdirSync(join(slot, 'v2', 'pk-a'), { recursive: true });
  mkdirSync(join(slot, 'v2', 'pk-b'), { recursive: true });

  // Existing immutable CAS receipt in shared store
  const existingSharedFile = join(shared, 'v2', 'pk-a', 'sha-original.json');
  const originalPayload = '{"verdict":"pass","digest":"authentic-001"}';
  writeFileSync(existingSharedFile, originalPayload);
  const originalInode = statSync(existingSharedFile).ino;

  // Wire read layer `slot/more -> shared`
  linkSharedCasReadLayer(slot, shared);

  // Planted tampered duplicate at the exact same CAS path inside slot
  writeFileSync(join(slot, 'v2', 'pk-a', 'sha-original.json'), '{"verdict":"TAMPERED"}');
  // Legitimate new receipt in slot
  const freshSlotFile = join(slot, 'v2', 'pk-b', 'sha-fresh.json');
  writeFileSync(freshSlotFile, '{"verdict":"pass","digest":"fresh-002"}');
  // Partial in-flight temp file that must never be published
  writeFileSync(join(slot, 'v2', 'pk-b', 'sha-partial.json.tmp.123'), '{"partial":true');

  const res = mergeSlotCasAtomic(slot, shared);
  assert.equal(res.skippedMore, true);
  assert.deepEqual(res.merged, ['v2/pk-b/sha-fresh.json']);
  assert.deepEqual(res.skippedExisting, ['v2/pk-a/sha-original.json']);
  assert.equal(res.methodByFile['v2/pk-b/sha-fresh.json'], 'hardlink');

  // Verify immutable entry was NOT clobbered (bytes + inode unchanged)
  assert.equal(readFileSync(existingSharedFile, 'utf8'), originalPayload);
  assert.equal(statSync(existingSharedFile).ino, originalInode);

  // Verify new entry shares inode via zero-copy hard-link and temp file was skipped
  const mergedDst = join(shared, 'v2', 'pk-b', 'sha-fresh.json');
  assert.equal(readFileSync(mergedDst, 'utf8'), '{"verdict":"pass","digest":"fresh-002"}');
  assert.equal(statSync(mergedDst).ino, statSync(freshSlotFile).ino);
  assert.equal(existsSync(join(shared, 'v2', 'pk-b', 'sha-partial.json.tmp.123')), false);
  assert.equal(existsSync(join(shared, 'more')), false, 'more/ symlink must never be copied into shared store');

  // Verify staged copy+link mode creates an isolated inode and still refuses overwrite
  const freshCopySlot = join(slot, 'v2', 'pk-b', 'sha-copy-mode.json');
  writeFileSync(freshCopySlot, '{"verdict":"pass","digest":"copy-003"}');
  const copyRes = mergeSlotCasAtomic(slot, shared, { mode: 'copy' });
  assert.deepEqual(copyRes.merged, ['v2/pk-b/sha-copy-mode.json']);
  assert.equal(copyRes.methodByFile['v2/pk-b/sha-copy-mode.json'], 'atomic-copy-link');
  assert.ok(copyRes.skippedExisting.includes('v2/pk-a/sha-original.json'));
  const copiedDst = join(shared, 'v2', 'pk-b', 'sha-copy-mode.json');
  assert.notEqual(statSync(copiedDst).ino, statSync(freshCopySlot).ino);
  assert.equal(readFileSync(existingSharedFile, 'utf8'), originalPayload);
  assert.ok(
    !readdirSync(join(shared, 'v2', 'pk-b')).some((n) => n.startsWith('.merge-tmp-')),
    'no staging temp files may remain after merge',
  );
});

test('PLANTED: mergeSlotCasAtomic refuses symlinks inside slot (other than more/) and inside shared destination', () => {
  const root = makeCaseDir('merge-symlink-refuse');
  const outside = join(root, 'outside.secret');
  const shared = join(root, 'shared');
  const slot = join(root, 'slot');
  writeFileSync(outside, 'TOP_SECRET');
  mkdirSync(shared, { recursive: true });
  mkdirSync(join(slot, 'v2'), { recursive: true });
  symlinkSync(outside, join(slot, 'v2', 'exfil.json'));

  assert.throws(
    () => mergeSlotCasAtomic(slot, shared),
    (err: unknown) => err instanceof SharedCasError && err.code === 'SYMLINK_REFUSED',
  );
  assert.equal(existsSync(join(shared, 'v2', 'exfil.json')), false);

  // Also test sinceMs filter on a clean slot
  const cleanSlot = join(root, 'clean-slot');
  writeAgedFile(join(cleanSlot, 'v2', 'old.json'), '{"old":1}', 1_700_000_000);
  writeAgedFile(join(cleanSlot, 'v2', 'new.json'), '{"new":1}', 1_700_005_000);
  const cutoff = statSync(join(cleanSlot, 'v2', 'new.json')).ctimeMs + 10_000;
  const skippedAll = mergeSlotCasAtomic(cleanSlot, shared, { sinceMs: cutoff });
  assert.deepEqual(skippedAll.merged, []);
});

test('PLANTED: pruneDeadPrekeys enforces maxFiles oldest-first, cleans empty prekey dirs, and honors graceMs & keepPerPrekey', () => {
  const root = makeCaseDir('prune-max-files');
  const prekeyDir = join(root, 'v2');
  const baseSec = 1_700_000_000;

  // 8 files across 3 prekey buckets with distinct mtimes (oldest first: a/1, a/2, b/1, b/2, a/3, c/1, c/2, c/3)
  writeAgedFile(join(prekeyDir, 'pk-a', 'r1.json'), '1'.repeat(100), baseSec + 10);
  writeAgedFile(join(prekeyDir, 'pk-a', 'r2.json'), '2'.repeat(100), baseSec + 20);
  writeAgedFile(join(prekeyDir, 'pk-b', 'r1.json'), '3'.repeat(100), baseSec + 30);
  writeAgedFile(join(prekeyDir, 'pk-b', 'r2.json'), '4'.repeat(100), baseSec + 40);
  writeAgedFile(join(prekeyDir, 'pk-a', 'r3.json'), '5'.repeat(100), baseSec + 50);
  writeAgedFile(join(prekeyDir, 'pk-c', 'r1.json'), '6'.repeat(100), baseSec + 60);
  writeAgedFile(join(prekeyDir, 'pk-c', 'r2.json'), '7'.repeat(100), baseSec + 70);
  writeAgedFile(join(prekeyDir, 'pk-c', 'r3.json'), '8'.repeat(100), baseSec + 80);

  // Dry run reports exact 5 oldest removals without deleting anything
  const dry = pruneDeadPrekeys(prekeyDir, { maxFiles: 3, dryRun: true });
  assert.equal(dry.scannedFiles, 8);
  assert.equal(dry.keptFiles, 3);
  assert.equal(dry.reclaimedBytes, 500);
  assert.deepEqual(dry.triggeredBy, ['max-files']);
  assert.deepEqual(dry.removedFiles, [
    'pk-a/r1.json',
    'pk-a/r2.json',
    'pk-b/r1.json',
    'pk-b/r2.json',
    'pk-a/r3.json',
  ]);
  assert.ok(existsSync(join(prekeyDir, 'pk-a', 'r1.json')), 'dryRun must not delete files');

  // Execute real prune down to maxFiles=3
  const real = pruneDeadPrekeys(prekeyDir, { maxFiles: 3 });
  assert.equal(real.keptFiles, 3);
  assert.equal(real.reclaimedBytes, 500);
  assert.deepEqual(real.removedFiles, dry.removedFiles);
  assert.deepEqual(real.removedEmptyDirs.toSorted(), ['pk-a', 'pk-b']);
  assert.equal(existsSync(join(prekeyDir, 'pk-a')), false, 'empty prekey dir should be removed');
  assert.equal(existsSync(join(prekeyDir, 'pk-b')), false, 'empty prekey dir should be removed');
  assert.ok(existsSync(prekeyDir), 'prekeyDir root itself must remain');
  assert.deepEqual(readdirSync(join(prekeyDir, 'pk-c')).toSorted(), ['r1.json', 'r2.json', 'r3.json']);

  // Grace window protects recently written entries even under keepPerPrekey
  const graceDir = join(root, 'grace-v2');
  const nowSec = baseSec + 7_200;
  writeAgedFile(join(graceDir, 'pk-x', 'old-1.json'), 'a'.repeat(50), nowSec - 7_000);
  writeAgedFile(join(graceDir, 'pk-x', 'old-2.json'), 'b'.repeat(50), nowSec - 5_000);
  writeAgedFile(join(graceDir, 'pk-x', 'fresh-1.json'), 'c'.repeat(50), nowSec - 60);
  writeAgedFile(join(graceDir, 'pk-x', 'fresh-2.json'), 'd'.repeat(50), nowSec - 30);
  const graced = pruneDeadPrekeys(graceDir, {
    maxFiles: 1,
    keepPerPrekey: 1,
    graceMs: DEFAULT_PREKEY_GRACE_MS,
    nowMs: nowSec * 1_000,
  });
  assert.deepEqual(graced.removedFiles, ['pk-x/old-1.json', 'pk-x/old-2.json']);
  assert.equal(graced.keptFiles, 2, 'both fresh files inside 1h grace window must survive');
  assert.equal(DEFAULT_MAX_PREKEY_FILES, 12_000);
  assert.equal(DEFAULT_MIN_FREE_BYTES, 12 * 1024 ** 3);
});

test('PLANTED: pruneDeadPrekeys enforces minFreeBytes floor even below maxFiles and refuses symlink/path traversal', () => {
  const root = makeCaseDir('prune-space-and-escape');
  const prekeyDir = join(root, 'space-v2');
  const baseSec = 1_700_000_000;

  writeAgedFile(join(prekeyDir, 'pk-1', 'f1.json'), 'x'.repeat(1_000), baseSec + 10);
  writeAgedFile(join(prekeyDir, 'pk-1', 'f2.json'), 'y'.repeat(1_000), baseSec + 20);
  writeAgedFile(join(prekeyDir, 'pk-1', 'f3.json'), 'z'.repeat(1_000), baseSec + 30);

  // File count (3) is far below maxFiles (100), but availBytes (8500) < minFreeBytes (10000): must reclaim >= 1500 B
  const spaceRes = pruneDeadPrekeys(prekeyDir, {
    maxFiles: 100,
    minFreeBytes: 10_000,
    availBytes: 8_500,
  });
  assert.deepEqual(spaceRes.triggeredBy, ['min-free-bytes']);
  assert.deepEqual(spaceRes.removedFiles, ['pk-1/f1.json', 'pk-1/f2.json']);
  assert.equal(spaceRes.reclaimedBytes, 2_000);
  assert.equal(spaceRes.keptFiles, 1);

  // Planted path traversal in prekeyDir argument
  assert.throws(
    () => pruneDeadPrekeys(`${prekeyDir}/../outside`, { maxFiles: 0 }),
    (err: unknown) => err instanceof SharedCasError && err.code === 'PATH_TRAVERSAL_REFUSED',
  );

  // Planted symlink escape inside prekeyDir must throw BEFORE deleting any file (outside OR inside)
  const victimDir = join(root, 'outside-victim');
  mkdirSync(victimDir, { recursive: true });
  const victimFile = join(victimDir, 'important.txt');
  writeFileSync(victimFile, 'DO_NOT_TOUCH');

  const escapePrekeyDir = join(root, 'escape-v2');
  writeAgedFile(join(escapePrekeyDir, 'pk-ok', 'normal.json'), 'normal', baseSec + 1);
  symlinkSync(victimFile, join(escapePrekeyDir, 'pk-ok', 'evil-link.json'));

  assert.throws(
    () => pruneDeadPrekeys(escapePrekeyDir, { maxFiles: 0 }),
    (err: unknown) => err instanceof SharedCasError && err.code === 'SYMLINK_REFUSED',
  );
  assert.equal(readFileSync(victimFile, 'utf8'), 'DO_NOT_TOUCH', 'outside symlink target must remain untouched');
  assert.ok(
    existsSync(join(escapePrekeyDir, 'pk-ok', 'normal.json')),
    'fail-closed refusal must abort before deleting any entry',
  );

  // Symlinked prekeyDir root itself is refused
  const symlinkRoot = join(root, 'link-root');
  symlinkSync(victimDir, symlinkRoot, 'dir');
  assert.throws(
    () => pruneDeadPrekeys(symlinkRoot, { maxFiles: 0 }),
    (err: unknown) => err instanceof SharedCasError && err.code === 'SYMLINK_REFUSED',
  );
  assert.equal(readFileSync(victimFile, 'utf8'), 'DO_NOT_TOUCH');

  // Invalid options fail closed
  assert.throws(
    () => pruneDeadPrekeys(prekeyDir, { maxFiles: -1 }),
    (err: unknown) => err instanceof SharedCasError && err.code === 'INVALID_OPTIONS',
  );
  assert.throws(
    () => pruneDeadPrekeys(prekeyDir, { keepPerPrekey: 0 }),
    (err: unknown) => err instanceof SharedCasError && err.code === 'INVALID_OPTIONS',
  );
});
