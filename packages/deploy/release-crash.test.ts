// SPDX-License-Identifier: MIT
// Catches: broken wire packing/unpacking or flag bit shifts in packages/deploy/release-crash.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  askReleaseCrashCore,
  decideReleaseCrash,
  isReleaseFrameValid,
  releaseFrameChecksum,
  type ReleaseCrashDiskState,
} from './index.ts';

const baseState = (over: Partial<ReleaseCrashDiskState> = {}): ReleaseCrashDiskState => ({
  isLive: false,
  link: 2,
  running: 2,
  prev: 1,
  intentPhase: 0,
  intentFrom: 0,
  intentTo: 0,
  unitDigest: 2,
  loadedDigest: 2,
  orderSha: 0,
  orderIsBack: false,
  owedBack: false,
  reloadDirty: false,
  owedWalk: 0,
  healthSha: 0,
  walkDoneSha: 0,
  journalSha: 2,
  journalTag: 1,
  ...over,
});

test('releaseFrameChecksum and isReleaseFrameValid enforce length >= 16 and 16-bit seq/checksum encoding', () => {
  const seq = 300; // exercises both low and high bytes (> 255)
  const sha = 3;
  const tag = 2;
  const expected = (seq * 131 + sha * 17 + tag * 31 + 4242) % 65_536;
  const csum = releaseFrameChecksum(seq, sha, tag);
  assert.equal(csum, expected);
  assert.equal(isReleaseFrameValid(16, seq, sha, tag, csum), true);
  assert.equal(isReleaseFrameValid(300, seq, sha, tag, csum), true, 'byteLen > 255 clamps cleanly to >= 16');
  assert.equal(isReleaseFrameValid(15, seq, sha, tag, csum), false, 'torn line < 16 rejected');
  assert.equal(isReleaseFrameValid(16, seq, sha, tag, (csum + 1) % 65_536), false, 'bad checksum rejected');
  assert.equal(isReleaseFrameValid(16, seq + 256, sha, tag, csum), false, 'high byte of seq checked');
  assert.equal(isReleaseFrameValid(16, seq, sha + 1, tag, csum), false, 'sha checked');
  assert.equal(isReleaseFrameValid(16, seq, sha, tag + 1, csum), false, 'tag checked');
  assert.equal(isReleaseFrameValid(16, seq, sha, tag, (csum + 256) % 65_536), false, 'high byte of checksum checked');
});

test('decideReleaseCrash packs all state fields, flag bits, and op/reply nibbles faithfully', () => {
  // Forward start when idle & off-air -> action 1 (write intent) with intentPhase=1, intentFrom=2, intentTo=3.
  const fwd = decideReleaseCrash({
    state: baseState({ orderSha: 3, orderIsBack: true }),
    cmd: 1,
    want: 3,
    personWalk: false,
    onAir: false,
    lastOp: 0,
    reply: 0,
  });
  assert.equal(fwd.action, 1);
  assert.equal(fwd.actSha, 3);
  assert.equal(fwd.state.intentPhase, 1);
  assert.equal(fwd.state.intentFrom, 2);
  assert.equal(fwd.state.intentTo, 3);
  assert.equal(fwd.state.orderSha, 3);
  assert.equal(fwd.state.orderIsBack, true);
  assert.equal(fwd.rollbackTarget, 2);

  // On-air blocks forward start -> action 9 (defer).
  const onAir = decideReleaseCrash({
    state: baseState(),
    cmd: 1,
    want: 3,
    personWalk: false,
    onAir: true,
    lastOp: 0,
    reply: 0,
  });
  assert.equal(onAir.action, 9);

  // Unknown reply (3) on read-only show (lastOp=1) retries read (action 10) instead of aborting.
  const retryRead = decideReleaseCrash({
    state: baseState({ isLive: true, link: 3, running: 3, prev: 2, intentPhase: 2, intentFrom: 3, intentTo: 2, owedBack: true }),
    cmd: 2,
    want: 0,
    personWalk: false,
    onAir: false,
    lastOp: 1,
    reply: 3,
  });
  assert.equal(retryRead.action, 10);
  assert.equal(retryRead.actSha, 3);
  assert.equal(retryRead.state.isLive, true);
  assert.equal(retryRead.state.owedBack, true);

  // Reload lost (lastOp=2, reply=3) keeps reloadDirty=true and triggers reload (action 3).
  const dirtyReload = decideReleaseCrash({
    state: baseState({ link: 3, running: 2, unitDigest: 2, loadedDigest: 2, intentPhase: 1, intentFrom: 2, intentTo: 3 }),
    cmd: 1,
    want: 3,
    personWalk: false,
    onAir: false,
    lastOp: 2,
    reply: 3,
  });
  assert.equal(dirtyReload.action, 3);
  assert.equal(dirtyReload.state.reloadDirty, true);
  assert.equal(dirtyReload.state.unitDigest, 2);
  assert.equal(dirtyReload.state.loadedDigest, 2);

  // Live personWalk persists owedWalk and advances to prev/journal when health + walkDone are set.
  const liveWalk = decideReleaseCrash({
    state: baseState({
      isLive: true,
      link: 3,
      running: 3,
      prev: 1,
      intentPhase: 1,
      intentFrom: 2,
      intentTo: 3,
      unitDigest: 3,
      loadedDigest: 3,
      healthSha: 3,
      owedWalk: 3,
      walkDoneSha: 0,
    }),
    cmd: 1,
    want: 3,
    personWalk: true,
    onAir: false,
    lastOp: 0,
    reply: 0,
  });
  assert.equal(liveWalk.action, 11);
  assert.equal(liveWalk.actSha, 2);
  assert.equal(liveWalk.state.owedWalk, 3);
  assert.equal(liveWalk.state.walkDoneSha, 3);

  // Post-intent-clear idempotent manual rollback (cmd=2, journalTag=2 on link) returns action 0 (done).
  const doneBack = decideReleaseCrash({
    state: baseState({ link: 2, running: 2, unitDigest: 2, loadedDigest: 2, journalSha: 2, journalTag: 2 }),
    cmd: 2,
    want: 0,
    personWalk: false,
    onAir: false,
    lastOp: 0,
    reply: 0,
  });
  assert.equal(doneBack.action, 0);
  assert.equal(doneBack.actSha, 2);
  assert.equal(doneBack.state.journalSha, 2);
  assert.equal(doneBack.state.journalTag, 2);

  // Raw wire ask returns exact 20-byte response for mode 0.
  const raw = askReleaseCrashCore(new Uint8Array(20));
  assert.equal(raw.length, 20);
});
