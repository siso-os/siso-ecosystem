// Planted-fault tests for event-driven settle loop (zero fixed sleeps).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertPageSettled,
  buildQuietFramesScript,
  SettleError,
  settlePage,
  type SettleDriver,
} from './settle.ts';

test('passes 2-round identical stable page and respects event order', async () => {
  const events: string[] = [];
  const frame = Buffer.from('png-stable-bytes-v1');
  const driver: SettleDriver = {
    waitForNetworkIdle: async () => { events.push('net'); },
    waitForFontsReady: async () => { events.push('fonts'); },
    waitForQuietFrames: async ({ quietFrames }) => {
      events.push(`quiet:${String(quietFrames)}`);
      return { quiet: true, framesObserved: quietFrames, mutationsObserved: 0 };
    },
    capturePng: async () => {
      events.push('capture');
      return frame;
    },
  };

  const result = await settlePage(driver, { quietFrames: 2, maxFrames: 10, maxRounds: 3 });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.rounds, 1);
    assert.equal(result.quietFrames, 2);
    assert.equal(result.totalFramesObserved, 4);
    assert.ok(result.png.equals(frame));
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
  }
  assert.deepEqual(events, [
    'net', 'fonts', 'quiet:2', 'capture',
    'net', 'fonts', 'quiet:2', 'capture',
  ]);
});

test('retries comparison round until two consecutive PNGs match', async () => {
  const frames = [
    Buffer.from('frame-loading'),
    Buffer.from('frame-ready'),
    Buffer.from('frame-ready'),
  ];
  let idx = 0;
  const driver: SettleDriver = {
    waitForNetworkIdle: async () => {},
    waitForFontsReady: async () => {},
    waitForQuietFrames: async () => ({ quiet: true, framesObserved: 2, mutationsObserved: 1 }),
    capturePng: async () => frames[idx++] ?? Buffer.from('frame-ready'),
  };

  const res = await assertPageSettled(driver, { quietFrames: 2, maxRounds: 4 });
  assert.equal(res.rounds, 2);
  assert.ok(res.png.equals(Buffer.from('frame-ready')));
});

test('rejects constantly mutating DOM as UNSTABLE_RENDER', async () => {
  const driver: SettleDriver = {
    waitForNetworkIdle: async () => {},
    waitForFontsReady: async () => {},
    waitForQuietFrames: async ({ maxFrames }) => ({
      quiet: false,
      framesObserved: maxFrames,
      mutationsObserved: maxFrames,
    }),
    capturePng: async () => Buffer.from('never-reached'),
  };

  const res = await settlePage(driver, { quietFrames: 2, maxFrames: 12, maxRounds: 3 });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, 'UNSTABLE_RENDER');
    assert.equal(res.totalMutationsObserved, 12);
  }
  await assert.rejects(
    async () => assertPageSettled(driver, { quietFrames: 2, maxFrames: 12 }),
    (err: unknown) => err instanceof SettleError && err.code === 'UNSTABLE_RENDER',
  );
});

test('rejects drifting PNG screenshots across maxRounds as UNSTABLE_RENDER', async () => {
  let n = 0;
  const driver: SettleDriver = {
    waitForNetworkIdle: async () => {},
    waitForFontsReady: async () => {},
    waitForQuietFrames: async () => ({ quiet: true, framesObserved: 2, mutationsObserved: 0 }),
    capturePng: async () => Buffer.from(`drift-${String(++n)}`),
  };

  const res = await settlePage(driver, { quietFrames: 2, maxRounds: 3 });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, 'UNSTABLE_RENDER');
    assert.equal(res.rounds, 3);
  }
});

test('buildQuietFramesScript uses MutationObserver, fonts.ready, rAF, and zero setTimeout', () => {
  const script = buildQuietFramesScript(3, 45);
  assert.match(script, /MutationObserver/);
  assert.match(script, /document\.fonts\.ready/);
  assert.match(script, /requestAnimationFrame/);
  assert.match(script, /quietStreak >= 3/);
  assert.match(script, /framesObserved >= 45/);
  assert.doesNotMatch(script, /setTimeout|setInterval/);
});
