// Catches: broken WarpClock build/env wiring, missed virtual-time advancement, worker/spawn race premature deadlines, or false greens on timing bugs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { findWarpClockSource, parseWarpDebug, prepareWarpClock, warpClockEnv } from './index.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

test('findWarpClockSource resolves explicit paths, repo source, and missing paths', (t) => {
  const dir = makeTmp(t, 'warpclock-find');
  assert.equal(findWarpClockSource(REPO_ROOT), join(REPO_ROOT, 'packages', 'testloop', 'warpclock.c'));
  assert.equal(findWarpClockSource(dir), join(import.meta.dirname, 'warpclock.c'));
  assert.equal(findWarpClockSource(REPO_ROOT, join(dir, 'missing.c')), null);
  const custom = join(dir, 'custom.c');
  writeFileSync(custom, '/* custom */\n');
  assert.equal(findWarpClockSource(REPO_ROOT, custom), custom);
});

test('parseWarpDebug extracts max warps and warped ms across multi-process logs', () => {
  assert.deepEqual(parseWarpDebug(''), { warps: 0, totalWarpedMs: 0 });
  assert.deepEqual(parseWarpDebug('unrelated stderr\n'), { warps: 0, totalWarpedMs: 0 });
  const out = [
    '[warpclock pid=101] warps=2 total_warped_ms=1500.5',
    '[warpclock pid=102] warps=7 total_warped_ms=4250.2',
    '[warpclock pid=103] warps=3 total_warped_ms=1800.0',
  ].join('\n');
  assert.deepEqual(parseWarpDebug(out), { warps: 7, totalWarpedMs: 4250.2 });
});

test('warpClockEnv composes LD_PRELOAD, WARP_SHM, WARP_DEBUG, and WARP_GRACE_MS cleanly', () => {
  const fresh = warpClockEnv({ PATH: '/usr/bin' }, '/x/warpclock.so', '/tmp/a.shm');
  assert.equal(fresh['LD_PRELOAD'], '/x/warpclock.so');
  assert.equal(fresh['WARP_SHM'], '/tmp/a.shm');
  assert.equal(fresh['WARP_DEBUG'], undefined);
  assert.equal(fresh['WARP_GRACE_MS'], undefined);

  const chained = warpClockEnv(
    { LD_PRELOAD: ' /y/other.so ' },
    '/x/warpclock.so',
    '/tmp/b.shm',
    { debug: true, graceMs: 0 },
  );
  assert.equal(chained['LD_PRELOAD'], '/x/warpclock.so:/y/other.so');
  assert.equal(chained['WARP_DEBUG'], '1');
  assert.equal(chained['WARP_GRACE_MS'], '0');

  const noDebug = warpClockEnv({ LD_PRELOAD: '   ' }, '/x/warpclock.so', '/tmp/c.shm', { debug: false });
  assert.equal(noDebug['LD_PRELOAD'], '/x/warpclock.so');
  assert.equal(noDebug['WARP_DEBUG'], undefined);
});

test('prepareWarpClock refuses non-Linux platforms cleanly', (t) => {
  const dir = makeTmp(t, 'warpclock-plat');
  const src = findWarpClockSource(REPO_ROOT);
  assert.ok(src !== null);
  const res = prepareWarpClock(src, dir, 'darwin');
  assert.ok('error' in res);
  assert.match(res.error, /warpclock needs Linux \(this is darwin\)/);
});

test('prepareWarpClock builds, caches, warps virtual timers, preserves worker/spawn races, and catches planted timing bugs on Linux', (t) => {
  if (process.platform !== 'linux') {
    const dir = makeTmp(t, 'warpclock-nonlinux');
    const src = findWarpClockSource(REPO_ROOT);
    assert.ok(src !== null);
    assert.ok('error' in prepareWarpClock(src, dir));
    return;
  }

  const root = makeTmp(t, 'warpclock-linux');
  const buildDir = join(root, 'build');
  const src = findWarpClockSource(REPO_ROOT);
  assert.ok(src !== null);

  // Invalid C source reports gcc failure cleanly and leaves no .so behind.
  const badC = join(root, 'bad.c');
  writeFileSync(badC, 'int broken( { return ; }\n');
  const badRes = prepareWarpClock(badC, buildDir);
  assert.ok('error' in badRes);
  assert.match(badRes.error, /gcc could not build warpclock/);

  // Real build + smoke test + warm cache hit (verify okFile is written and reused without rewrite).
  const first = prepareWarpClock(src, buildDir);
  assert.ok('lib' in first, 'error' in first ? first.error : '');
  assert.equal(existsSync(first.lib), true);
  const okFile = join(dirname(first.lib), 'smoke.ok');
  assert.equal(readFileSync(okFile, 'utf8'), 'ok\n');
  writeFileSync(okFile, 'cached\n');
  const second = prepareWarpClock(src, buildDir);
  assert.deepEqual(second, first);
  assert.equal(readFileSync(okFile, 'utf8'), 'cached\n');

  // Shared library that does not warp time fails the smoke test cleanly.
  const noopC = join(root, 'noop.c');
  writeFileSync(noopC, 'void warp_noop(void) {}\n');
  const noopRes = prepareWarpClock(noopC, buildDir);
  assert.ok('error' in noopRes);
  assert.match(noopRes.error, /warpclock smoke run failed.*warps 0/);

  const runScript = (name: string, code: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'run.mjs');
    const shm = join(dir, 'warp.shm');
    writeFileSync(file, code);
    return spawnSync(process.execPath, [file], {
      encoding: 'utf8',
      timeout: 30_000,
      env: warpClockEnv(process.env, first.lib, shm, { debug: true }),
    });
  };

  // 1. Virtual clock ordering + loopback HTTP stall abort (all virtual timestamps preserved).
  const timers = runScript('timers', `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const order = [];
    const t0 = performance.now();
    await Promise.all([
      delay(800).then(() => order.push(['B', performance.now() - t0])),
      delay(400).then(() => order.push(['A', performance.now() - t0])),
    ]);
    assert.deepEqual(order.map((x) => x[0]), ['A', 'B']);
    assert.ok(order[0][1] >= 380 && order[1][1] >= 780);
    const srv = http.createServer((_req, _res) => {});
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const h0 = performance.now();
    let aborted = false;
    try {
      await fetch(\`http://127.0.0.1:\${port}/stall\`, { signal: AbortSignal.timeout(1200) });
    } catch (err) {
      aborted = err.name === 'TimeoutError' || err.name === 'AbortError';
    } finally { srv.close(); }
    assert.equal(aborted, true);
    assert.ok(performance.now() - h0 >= 1150);
  `);
  assert.equal(timers.status, 0, timers.stderr);
  const timerStats = parseWarpDebug(timers.stderr);
  assert.ok(timerStats.warps >= 1, `expected warps >= 1, got ${JSON.stringify(timerStats)}`);
  assert.ok(timerStats.totalWarpedMs >= 1500, `expected warped >= 1500ms, got ${JSON.stringify(timerStats)}`);

  // A waiter that input has woken but the scheduler has not run yet is not idle. SIGSTOP holds one in that state.
  const echo = join(root, 'echo');
  writeFileSync(`${echo}.c`, `#include <poll.h>
#include <unistd.h>
int main(void) {
  char c; struct pollfd in = {0, POLLIN, 0};
  while (poll(&in, 1, 60000) > 0 && read(0, &c, 1) > 0) if (write(1, &c, 1) != 1) return 1;
}`);
  assert.equal(spawnSync('gcc', ['-o', echo, `${echo}.c`]).status, 0);
  const woken = runScript('woken', `
    import assert from 'node:assert/strict';
    import { spawn, spawnSync } from 'node:child_process';
    import { once } from 'node:events';
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const child = spawn(${JSON.stringify(echo)});
    child.stdin.write('a');
    await once(child.stdout, 'data');
    await delay(500);
    child.kill('SIGSTOP');
    spawnSync('/bin/sh', ['-c', '(sleep 0.3; kill -CONT ' + child.pid + ') >/dev/null 2>&1 &'], { env: {} });
    child.stdin.write('b');
    assert.equal(String(await Promise.race([once(child.stdout, 'data'), delay(5000).then(() => 'premature deadline')])), 'b');
    child.stdin.end();
    assert.deepEqual(await once(child, 'exit'), [0, null]);
  `);
  assert.equal(woken.status, 0, woken.stderr);
  assert.ok(parseWarpDebug(woken.stderr).warps >= 1, woken.stderr);

  // 2. Worker-thread CPU race + posix_spawn child race: zero premature deadline before real work completes.
  const races = runScript('races', `
    import assert from 'node:assert/strict';
    import { execFile } from 'node:child_process';
    import { scryptSync } from 'node:crypto';
    import { once } from 'node:events';
    import { promisify } from 'node:util';
    import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
    if (!isMainThread) {
      parentPort.postMessage(scryptSync(workerData, 'proof', 32).toString('hex'));
    } else {
      async function within(work, deadline) {
        const start = performance.now();
        let alarm;
        try {
          const result = await Promise.race([work, new Promise((_, reject) => {
            alarm = setTimeout(() => reject(new Error('premature deadline')), deadline);
          })]);
          assert.ok(performance.now() - start < deadline, 'clock jumped past result');
          return result;
        } finally { clearTimeout(alarm); }
      }
      for (let i = 0; i < 6; i++) {
        const key = String(i);
        const w = new Worker(new URL(import.meta.url), { workerData: key });
        const exit = once(w, 'exit');
        const [got] = await within(once(w, 'message'), 5000);
        assert.equal(got, scryptSync(key, 'proof', 32).toString('hex'));
        assert.deepEqual(await exit, [0]);
      }
      for (let i = 0; i < 6; i++) {
        const { stdout, stderr } = await within(promisify(execFile)('/bin/sh', ['-c', 'sleep 0.05; exec /bin/echo ok']), 30_000);
        assert.deepEqual([stdout, stderr], ['ok\\n', '']);
      }
      const s = performance.now();
      await new Promise((r) => setTimeout(r, 3000));
      assert.ok(performance.now() - s >= 2998);
    }
  `);
  assert.equal(races.status, 0, races.stderr);
  assert.ok(parseWarpDebug(races.stderr).warps >= 1, races.stderr);

  // 3. Planted timing bugs MUST still fail under WarpClock (0/3 false greens).
  const plantsDir = join(root, 'plants');
  mkdirSync(plantsDir, { recursive: true });
  const plantsFile = join(plantsDir, 'planted.test.mjs');
  writeFileSync(plantsFile, `
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    test('PLANTED BUG 1: deadline too short for slow work', async () => {
      const winner = await Promise.race([delay(2000).then(() => 'work'), delay(500).then(() => 'timeout')]);
      assert.equal(winner, 'work');
    });
    test('PLANTED BUG 2: wrong timer order', async () => {
      const order = [];
      await Promise.all([delay(1200).then(() => order.push('first')), delay(300).then(() => order.push('second'))]);
      assert.deepEqual(order, ['first', 'second']);
    });
    test('PLANTED BUG 3: missing backoff delay', async () => {
      const t0 = performance.now();
      await delay(20);
      assert.ok(performance.now() - t0 >= 500);
    });
  `);
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv['NODE_TEST_CONTEXT'];
  const plants = spawnSync(process.execPath, ['--test', '--test-reporter=tap', plantsFile], {
    encoding: 'utf8',
    timeout: 30_000,
    env: warpClockEnv(cleanEnv, first.lib, join(plantsDir, 'warp.shm'), { debug: true }),
  });
  const combined = plants.stdout + plants.stderr;
  assert.equal(plants.status, 1, combined);
  assert.match(combined, /# fail 3/);
  assert.equal((combined.match(/code: 'ERR_ASSERTION'/g) ?? []).length, 3, combined);
});
