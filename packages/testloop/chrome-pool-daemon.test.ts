// Tests for chrome-pool-daemon: real CDP pipe protocol, warm pool reuse, virtual-time hook,
// multi-driver support (chromium-cdp, orlok, native-kit), and planted cross-test cookie/localStorage/sessionStorage leak rejection.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, join } from 'node:path';
import { describe, test } from 'node:test';
import { makeTmp } from '../../test-support/harness.ts';
import {
  assertCleanContextIsolation,
  ChromePoolDaemon,
  createBrowserPoolDriver,
  createChromiumCdpDriver,
  createNativeKitDriver,
  createOrlokDriver,
  findChromiumBinary,
  IsolationLeakError,
  type BrowserDriverKind,
  type BrowserPoolDriver,
  type ChromePoolHealth,
  type ChromePoolOptions,
  type ContextCreateOptions,
  type ContextLease,
  type ContextStateSnapshot,
  type DriverSession,
  type IsolatedContextHandle,
  type PoolCookie,
  type ViewportSize,
  type VirtualTimeOptions,
  type VirtualTimeState,
} from './chrome-pool.api.ts';

/**
 * Executable Node-based CDP pipe server (fd 3 read, fd 4 write, `\0`-framed JSON-RPC).
 * Simulates real isolated BrowserContexts with separate cookie jars, JS-executed localStorage/sessionStorage,
 * lifecycle events (including a stale loaderId before the real loaderId), and CDP call logging.
 */
function writePretendCdpBrowser(dir: string, name = 'pretend-cdp'): string {
  const binPath = join(dir, name);
  const script = `#!${process.execPath}
'use strict';
const { createReadStream, createWriteStream } = require('node:fs');

const out = createWriteStream('', { fd: 4 });
const send = (msg) => out.write(JSON.stringify(msg) + '\\0');
const argv = process.argv.slice(2);

if (process.env.PRETEND_HELPER_PID_FILE) {
  const { spawn } = require('node:child_process');
  const { writeFileSync } = require('node:fs');
  const profile = (argv.find((a) => a.startsWith('--user-data-dir=')) || '').slice('--user-data-dir='.length);
  if (process.env.PRETEND_PROFILE_FILE) writeFileSync(process.env.PRETEND_PROFILE_FILE, profile, 'utf8');
  const helperCode = [
    "const { mkdirSync, writeFileSync } = require('node:fs');",
    "const { join } = require('node:path');",
    'const dir = join(' + JSON.stringify(profile) + ", 'Default');",
    'mkdirSync(dir, { recursive: true });',
    'let n = 0;',
    "setInterval(() => { try { writeFileSync(join(dir, 'w-' + String(n++)), 'x'); } catch { return; } }, 5);",
  ].join('\\n');
  const helper = spawn(process.execPath, ['-e', helperCode], { stdio: 'ignore' });
  writeFileSync(process.env.PRETEND_HELPER_PID_FILE, String(helper.pid), 'utf8');
}

let ctxSeq = 0;
let targetSeq = 0;
let sessionSeq = 0;
const contexts = new Map();
const sessions = new Map();

function makeStorage(map) {
  return {
    get length() { return Object.keys(map).length; },
    key(i) { const k = Object.keys(map)[i]; return k === undefined ? null : k; },
    getItem(k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
    setItem(k, v) { map[String(k)] = String(v); },
    clear() { for (const k of Object.keys(map)) delete map[k]; },
  };
}

function ensureCtx(ctxId) {
  let c = contexts.get(ctxId);
  if (!c) {
    c = {
      cookies: [],
      localStorage: {},
      sessionStorage: {},
      virtualTimeCalls: [],
      cdpCalls: [],
      navDone: false,
    };
    contexts.set(ctxId, c);
  }
  return c;
}

function handle({ id, method, params = {}, sessionId }) {
  if (method === 'Browser.getVersion') {
    if (process.env.PRETEND_FAIL_VERSION === '1') {
      send({ id, error: { message: 'bad-version' } });
      return;
    }
    if (process.env.PRETEND_HANG_VERSION === '1') return;
    send({ id, result: { product: 'PretendCDP/130' } });
    return;
  }
  if (method === 'Target.createBrowserContext') {
    const browserContextId = 'ctx-' + String(++ctxSeq);
    ensureCtx(browserContextId);
    send({ id, result: { browserContextId } });
    return;
  }
  if (method === 'Target.disposeBrowserContext') {
    contexts.delete(params.browserContextId);
    send({ id, result: {} });
    return;
  }
  if (method === 'Target.createTarget') {
    const targetId = 'target-' + String(++targetSeq);
    send({ id, result: { targetId } });
    sessions.set(targetId, params.browserContextId);
    return;
  }
  if (method === 'Target.attachToTarget') {
    const sid = 'session-' + String(++sessionSeq);
    sessions.set(sid, sessions.get(params.targetId));
    send({ id, result: { sessionId: sid } });
    return;
  }
  const ctxId = sessions.get(sessionId);
  const ctx = ctxId ? ensureCtx(ctxId) : null;
  if (ctx) ctx.cdpCalls.push({ method, params });
  if (method === 'Page.navigate') {
    if (ctx) ctx.navDone = false;
    send({ id, result: { loaderId: params.url } });
    send({ method: 'Page.lifecycleEvent', sessionId, params: { name: 'DOMContentLoaded', loaderId: 'stale-loader' } });
    setTimeout(() => {
      if (ctx) ctx.navDone = true;
      send({ method: 'Page.lifecycleEvent', sessionId, params: { name: 'DOMContentLoaded', loaderId: params.url } });
    }, 15);
    return;
  }
  if (method === 'Network.setCookie' && ctx) {
    ctx.cookies.push({ name: params.name, value: params.value, domain: params.domain, path: params.path || '/' });
    send({ id, result: { success: true } });
    return;
  }
  if (method === 'Network.getCookies' && ctx) {
    send({ id, result: { cookies: ctx.cookies } });
    return;
  }
  if (method === 'Network.clearBrowserCookies' && ctx) {
    ctx.cookies = [];
    send({ id, result: {} });
    return;
  }
  if (method === 'Emulation.setVirtualTimePolicy' && ctx) {
    ctx.virtualTimeCalls.push(params);
    send({ id, result: { virtualTimeTicksBase: 0 } });
    return;
  }
  if (method === 'Runtime.evaluate' && ctx) {
    const expr = String(params.expression || '');
    if (expr === '__ERR_MSG__') { send({ id, error: { message: 'boom-cdp' } }); return; }
    if (expr === '__ERR_EMPTY__') { send({ id, error: {} }); return; }
    if (expr === '__HANG__') { return; }
    if (expr === '__EXIT_NOW__') { process.exit(42); }
    if (expr === '__EVAL_EXCEPTION__') { send({ id, result: { exceptionDetails: { text: 'ReferenceError' } } }); return; }
    if (expr === 'window.__vtCalls') { send({ id, result: { result: { value: ctx.virtualTimeCalls } } }); return; }
    if (expr === 'window.__cdpCalls') { send({ id, result: { result: { value: ctx.cdpCalls } } }); return; }
    if (expr === 'window.__argv') { send({ id, result: { result: { value: argv } } }); return; }
    if (expr === 'window.__navDone') { send({ id, result: { result: { value: ctx.navDone } } }); return; }
    try {
      const fn = new Function('localStorage', 'sessionStorage', 'return (' + expr + ');');
      const val = fn(makeStorage(ctx.localStorage), makeStorage(ctx.sessionStorage));
      send({ id, result: { result: { value: val } } });
    } catch (e) {
      send({ id, result: { exceptionDetails: { text: String(e && e.message ? e.message : e) } } });
    }
    return;
  }
  send({ id, result: {} });
}

let rest = '';
createReadStream('', { fd: 3, encoding: 'utf8' }).on('data', (chunk) => {
  const lines = (rest + chunk).split('\\0');
  rest = lines.pop() || '';
  for (const line of lines) if (line.trim()) handle(JSON.parse(line));
}).on('end', () => process.exit(0));
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

/** Creates a deliberately leaky driver that fails to isolate cookies, localStorage, sessionStorage, or contextIds. */
function makeLeakyDriver(
  mode: 'cookie-leak' | 'localstorage-leak' | 'sessionstorage-leak' | 'duplicate-context-id',
): BrowserPoolDriver {
  const sharedCookies: PoolCookie[] = [];
  const sharedLocalStorage: Record<string, string> = {};
  const sharedSessionStorage: Record<string, string> = {};
  let seq = 0;

  return {
    kind: 'chromium-cdp',
    id: `planted-leaky-${mode}`,
    launch(): Promise<DriverSession> {
      return Promise.resolve({
        driverKind: 'chromium-cdp',
        pid: 4242,
        startedAtMs: Date.now(),
        capabilities: { cdp: true, browserContexts: true, virtualTime: true, storageInspection: true },
        createContext(opts: ContextCreateOptions): Promise<IsolatedContextHandle> {
          const contextId = mode === 'duplicate-context-id' ? 'reused-ctx-1' : `leaky-ctx-${String(++seq)}`;
          if (mode === 'sessionstorage-leak' && seq > 1) {
            sharedSessionStorage['tab_draft'] = 'leaked-draft';
          }
          const handle: IsolatedContextHandle = {
            contextId,
            targetId: `t-${contextId}`,
            sessionId: `s-${contextId}`,
            viewport: opts.viewport,
            send: () => Promise.resolve({}),
            say: () => undefined,
            onEvent: () => () => undefined,
            navigate: () => Promise.resolve(null),
            evaluate: () => Promise.resolve(null),
            setCookie(cookie: PoolCookie): Promise<void> {
              if (mode === 'cookie-leak') sharedCookies.push(cookie);
              return Promise.resolve();
            },
            getCookies: () => Promise.resolve([...sharedCookies]),
            setLocalStorage(key: string, value: string): Promise<void> {
              if (mode === 'localstorage-leak') sharedLocalStorage[key] = value;
              return Promise.resolve();
            },
            getLocalStorage: () => Promise.resolve({ ...sharedLocalStorage }),
            installVirtualTime(vt: VirtualTimeOptions): Promise<VirtualTimeState> {
              return Promise.resolve({ enabled: true, policy: vt.policy, virtualTimeMs: 0, budgetMs: vt.budgetMs, ticks: 1 });
            },
            advanceVirtualTime(ms: number): Promise<VirtualTimeState> {
              return Promise.resolve({ enabled: true, policy: 'advance', virtualTimeMs: ms, budgetMs: ms, ticks: 2 });
            },
            snapshotState(): Promise<ContextStateSnapshot> {
              return Promise.resolve({
                cookies: [...sharedCookies],
                localStorage: { ...sharedLocalStorage },
                sessionStorage: { ...sharedSessionStorage },
              });
            },
            clearStorage: () => Promise.resolve(),
          };
          return Promise.resolve(handle);
        },
        disposeContext: () => Promise.resolve(),
        health: () => Promise.resolve(true),
        close: () => Promise.resolve(),
      });
    },
  };
}

describe('chrome-pool-daemon', { concurrency: true }, () => {
  test('warm persistent browser boots ONCE across 5 E2E leases with strict isolation, CDP flags/lifecycle, and virtual time', async (t) => {
    const dir = makeTmp(t, 'chrome-pool-warm');
    const cdpBin = writePretendCdpBrowser(dir);
    const defaultViewport: ViewportSize = { width: 390, height: 844 };
    const driver = createBrowserPoolDriver('chromium-cdp', { bin: cdpBin, timeoutMs: 15_000 });
    assert.equal(driver.kind, 'chromium-cdp');
    assert.equal(driver.id, 'chromium-cdp');

    const poolOpts: ChromePoolOptions = {
      driver,
      defaultViewport,
      launchOptions: { extraFlags: ['--custom-pool-flag'] },
      virtualTime: { policy: 'pauseIfNetworkFetchesPending', budgetMs: 500, initialVirtualTimeEpochMs: 1_700_000_000_000 },
    };
    const pool = new ChromePoolDaemon(poolOpts);
    t.after(() => pool.close());

    assert.equal(pool.health().started, false);
    assert.equal(pool.health().driverKind, 'chromium-cdp');

    // Test 1: cold boot, verifies exact CDP flags, lifecycle, metrics, storage, cookies, and virtual time
    const lease1: ContextLease = await pool.acquire({ testId: 'suite-1/login' });
    const expectedKind: BrowserDriverKind = 'chromium-cdp';
    assert.ok(lease1.leaseId.startsWith('lease-'));
    assert.equal(lease1.testId, 'suite-1/login');
    assert.equal(lease1.warmHit, false);
    assert.equal(lease1.driverKind, expectedKind);
    assert.ok(lease1.acquiredAtMs > 1_000_000_000_000);
    assert.equal(lease1.context.contextId, 'ctx-1');
    assert.equal(lease1.context.targetId, 'target-1');
    assert.equal(lease1.context.sessionId, 'session-1');
    assert.deepEqual(lease1.context.viewport, defaultViewport);

    const argv = await lease1.context.evaluate('window.__argv');
    assert.ok(Array.isArray(argv));
    for (const flag of [
      '--headless',
      '--remote-debugging-pipe',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--custom-pool-flag',
    ]) {
      assert.ok(argv.includes(flag), `missing required flag ${flag}`);
    }
    assert.ok(argv.some((a) => typeof a === 'string' && a.startsWith('--user-data-dir=')), 'must pass --user-data-dir');

    const cdpCalls = await lease1.context.evaluate('window.__cdpCalls');
    assert.ok(Array.isArray(cdpCalls));
    assert.ok(
      cdpCalls.some((c: unknown) => JSON.stringify(c) === JSON.stringify({ method: 'Page.setLifecycleEventsEnabled', params: { enabled: true } })),
    );
    assert.ok(
      cdpCalls.some(
        (c: unknown) =>
          JSON.stringify(c) ===
          JSON.stringify({
            method: 'Emulation.setDeviceMetricsOverride',
            params: { width: 390, height: 844, deviceScaleFactor: 1, mobile: false },
          }),
      ),
    );

    // Navigate waits for matching loaderId (ignores stale-loader event)
    assert.equal(await lease1.context.navigate('http://127.0.0.1:4173/login'), null);
    assert.equal(await lease1.context.evaluate('window.__navDone'), true);

    await lease1.context.setCookie({ name: 'session_id', value: 'secret-test-1', domain: '127.0.0.1' });
    await lease1.context.setLocalStorage('auth_token', 'jwt-from-test-1');
    assert.deepEqual(await lease1.context.getCookies(), [
      { name: 'session_id', value: 'secret-test-1', domain: '127.0.0.1', path: '/' },
    ]);
    assert.deepEqual(await lease1.context.getLocalStorage(), { auth_token: 'jwt-from-test-1' });

    assert.deepEqual(lease1.virtualTime, {
      enabled: true,
      policy: 'pauseIfNetworkFetchesPending',
      virtualTimeMs: 1_700_000_000_000,
      budgetMs: 500,
      ticks: 1,
    });
    const vtCalls = await lease1.context.evaluate('window.__vtCalls');
    assert.deepEqual(vtCalls, [{ policy: 'pauseIfNetworkFetchesPending', budget: 500, initialVirtualTime: 1_700_000_000 }]);

    const vtZero = await lease1.context.advanceVirtualTime(0);
    assert.equal(vtZero.virtualTimeMs, 1_700_000_000_000);
    assert.equal(vtZero.budgetMs, 0);
    assert.equal(vtZero.ticks, 2);

    const vt2 = await lease1.context.advanceVirtualTime(2500);
    assert.equal(vt2.virtualTimeMs, 1_700_000_002_500);
    assert.equal(vt2.ticks, 3);
    await assert.rejects(() => lease1.context.advanceVirtualTime(-10), /non-negative ms/);
    await assert.rejects(() => lease1.context.advanceVirtualTime(Number.NaN), /non-negative ms/);
    await assert.rejects(() => lease1.context.evaluate('__ERR_MSG__'), /boom-cdp/);
    await assert.rejects(() => lease1.context.evaluate('__ERR_EMPTY__'), /CDP error/);
    await assert.rejects(() => lease1.context.evaluate('__EVAL_EXCEPTION__'), /eval failed: ReferenceError/);
    await lease1.release();

    // Tests 2..5: all warm hits on the SAME browser PID, zero leaked cookies or localStorage
    const firstPid = pool.health().pid;
    assert.ok(firstPid !== null && firstPid > 0);
    for (let i = 2; i <= 5; i++) {
      const lease = await pool.acquire({ testId: `suite-${String(i)}/isolated` });
      assert.equal(lease.warmHit, true);
      assert.deepEqual(await lease.context.getCookies(), []);
      assert.deepEqual(await lease.context.getLocalStorage(), {});
      assert.equal(pool.health().pid, firstPid);
      await lease.release();
    }

    const health: ChromePoolHealth = pool.health();
    assert.equal(health.started, true);
    assert.equal(health.driverKind, 'chromium-cdp');
    assert.equal(health.coldBoots, 1);
    assert.ok(health.coldBootMs > 0);
    assert.equal(health.warmLeases, 5);
    assert.equal(health.activeLeases, 0);
    assert.equal(health.disposedContexts, 5);
    assert.equal(health.isolationViolations, 0);
    assert.ok(health.averageAcquireMs > 0);

    // Leave a lease active to verify close() disposes it cleanly
    await pool.acquire({ testId: 'left-open' });
    assert.equal(pool.health().activeLeases, 1);
    await pool.close();
    assert.equal(pool.health().closed, true);
    assert.equal(pool.health().activeLeases, 0);
    assert.equal(pool.health().disposedContexts, 6);
    await assert.rejects(() => pool.acquire(), /daemon is closed/);
  });

  test('CDP error/timeout/crash handling, default advance policy, and bootPromise retry/recovery', async (t) => {
    const dir = makeTmp(t, 'chrome-pool-cdp-edge');
    const cdpBin = writePretendCdpBrowser(dir);

    // 1. Browser.getVersion failure rejects launch()
    const badVerDriver = createChromiumCdpDriver({ bin: cdpBin, timeoutMs: 15_000 });
    await assert.rejects(() => badVerDriver.launch({ env: { PRETEND_FAIL_VERSION: '1' } }), /bad-version/);

    // 2. CDP timeout rejects cleanly (also proves timeoutMs option propagates)
    const fastTimeoutDriver = createChromiumCdpDriver({ bin: cdpBin, timeoutMs: 150 });
    await assert.rejects(() => fastTimeoutDriver.launch({ env: { PRETEND_HANG_VERSION: '1' } }), /CDP did not answer Browser\.getVersion within 150 ms/);

    // 3. Mid-flight crash rejects pending ask() and makes session.health() return false
    const crashDriver = createChromiumCdpDriver({ bin: cdpBin, timeoutMs: 15_000 });
    const session = await crashDriver.launch();
    t.after(() => session.close());
    const ctx = await session.createContext({ viewport: { width: 800, height: 600 } });
    // Calling advanceVirtualTime before installVirtualTime uses default policy 'advance'
    const adv = await ctx.advanceVirtualTime(100);
    assert.equal(adv.policy, 'advance');
    assert.equal(adv.virtualTimeMs, 100);
    assert.equal(await session.health(), true);
    await assert.rejects(() => ctx.evaluate('__EXIT_NOW__'), /exited \(42\)/);
    assert.equal(await session.health(), false);

    // 4. bootPromise resets on failure AND on success so retries & unhealthy re-boots work
    let attempts = 0;
    let healthy = true;
    const flakyDriver: BrowserPoolDriver = {
      kind: 'chromium-cdp',
      id: 'flaky',
      launch(): Promise<DriverSession> {
        attempts++;
        if (attempts === 1) return Promise.reject(new Error('transient-boot-fail'));
        const bootNum = attempts;
        return Promise.resolve({
          driverKind: 'chromium-cdp',
          pid: 1000 + bootNum,
          startedAtMs: Date.now(),
          capabilities: { cdp: true, browserContexts: true, virtualTime: true, storageInspection: true },
          createContext: () => Promise.reject(new Error('unused')),
          disposeContext: () => Promise.resolve(),
          health: () => Promise.resolve(healthy),
          close: () => Promise.resolve(),
        });
      },
    };
    const retryPool = new ChromePoolDaemon({ driver: flakyDriver });
    t.after(() => retryPool.close());
    await assert.rejects(() => retryPool.ensureWarm(), /transient-boot-fail/);
    const s1 = await retryPool.ensureWarm();
    assert.equal(s1.pid, 1002);
    healthy = false;
    const s2 = await retryPool.ensureWarm();
    assert.equal(s2.pid, 1003);
    assert.equal(retryPool.health().coldBoots, 2);
  });

  test('PLANTED cross-test cookie, localStorage, sessionStorage, and duplicate contextId leaks are ALL rejected', async (t) => {
    // 1. Planted cookie leak
    const cookiePool = new ChromePoolDaemon({ driver: makeLeakyDriver('cookie-leak') });
    t.after(() => cookiePool.close());
    const c1 = await cookiePool.acquire({ testId: 'test-1' });
    await c1.context.setCookie({ name: 'session_cookie', value: 'leaked-secret', domain: 'localhost' });
    await c1.release();

    await assert.rejects(
      () => cookiePool.acquire({ testId: 'test-2' }),
      (err: unknown) => {
        assert.ok(err instanceof IsolationLeakError);
        assert.equal(err.name, 'IsolationLeakError');
        assert.equal(err.contextId, 'leaky-ctx-2');
        assert.deepEqual(err.leakedCookies, ['session_cookie']);
        assert.deepEqual(err.leakedLocalStorageKeys, []);
        assert.deepEqual(err.leakedSessionStorageKeys, []);
        assert.equal(err.message.includes('sessionStorage='), false);
        return true;
      },
    );
    assert.equal(cookiePool.health().isolationViolations, 1);
    assert.equal(cookiePool.health().activeLeases, 0);

    // 2. Planted localStorage leak
    const lsPool = new ChromePoolDaemon({ driver: makeLeakyDriver('localstorage-leak') });
    t.after(() => lsPool.close());
    const l1 = await lsPool.acquire({ testId: 'test-1' });
    await l1.context.setLocalStorage('user_jwt', 'leaked-token');
    await l1.release();

    await assert.rejects(
      () => lsPool.acquire({ testId: 'test-2' }),
      (err: unknown) => {
        assert.ok(err instanceof IsolationLeakError);
        assert.deepEqual(err.leakedLocalStorageKeys, ['user_jwt']);
        return true;
      },
    );
    assert.equal(lsPool.health().isolationViolations, 1);

    // 3. Planted sessionStorage leak
    const ssPool = new ChromePoolDaemon({ driver: makeLeakyDriver('sessionstorage-leak') });
    t.after(() => ssPool.close());
    const s1 = await ssPool.acquire({ testId: 'test-1' });
    await s1.release();
    await assert.rejects(
      () => ssPool.acquire({ testId: 'test-2' }),
      (err: unknown) => {
        assert.ok(err instanceof IsolationLeakError);
        assert.deepEqual(err.leakedSessionStorageKeys, ['tab_draft']);
        assert.match(err.message, /sessionStorage=\[tab_draft\]/);
        return true;
      },
    );

    // 4. Planted duplicate active browserContextId
    const dupPool = new ChromePoolDaemon({ driver: makeLeakyDriver('duplicate-context-id') });
    t.after(() => dupPool.close());
    const d1 = await dupPool.acquire({ testId: 'concurrent-1' });
    await assert.rejects(
      () => dupPool.acquire({ testId: 'concurrent-2' }),
      (err: unknown) => {
        assert.ok(err instanceof IsolationLeakError);
        assert.match(err.message, /duplicate browserContextId/);
        return true;
      },
    );
    await assert.rejects(
      () => assertCleanContextIsolation(d1.context, new Set([d1.context.contextId])),
      IsolationLeakError,
    );
    await d1.release();
  });

  test('driver abstraction supports chromium-cdp, orlok, native-kit, PATH/env lookup, extraFlags, and findChromiumBinary', async (t) => {
    const dir = makeTmp(t, 'chrome-pool-drivers');
    const pathBinDir = join(dir, 'bin-on-path');
    mkdirSync(pathBinDir, { recursive: true });
    const orlokBin = writePretendCdpBrowser(pathBinDir, 'orlok');
    const nkBin = writePretendCdpBrowser(dir, 'native-kit');

    const missingOrlok = createOrlokDriver({ env: { PATH: '' }, home: dir });
    assert.equal(missingOrlok.kind, 'orlok');
    assert.equal(missingOrlok.id, 'orlok');
    await assert.rejects(() => missingOrlok.launch(), /binary "orlok" is MISSING/);

    const badEnvOrlok = createOrlokDriver({ env: { SISO_ORLOK_BIN: join(dir, 'nope') }, home: dir });
    await assert.rejects(() => badEnvOrlok.launch(), /SISO_ORLOK_BIN binary not found/);

    const missingNativeKit = createNativeKitDriver({ env: { PATH: '' }, home: dir });
    assert.equal(missingNativeKit.kind, 'native-kit');
    assert.equal(missingNativeKit.id, 'native-kit');
    await assert.rejects(() => missingNativeKit.launch(), /binary "native-kit" is MISSING/);

    // Discovers orlok via PATH (with leading empty segment to verify empty-entry filtering) + forwards extraFlags
    const orlokPool = new ChromePoolDaemon({
      driver: createBrowserPoolDriver('orlok', { env: { PATH: `${delimiter}${pathBinDir}` }, home: join(dir, 'no-home') }),
      launchOptions: { extraFlags: ['--orlok-extra'] },
      maxActiveContexts: 1,
    });
    t.after(() => orlokPool.close());
    const oLease = await orlokPool.acquire();
    assert.equal(oLease.driverKind, 'orlok');
    const oArgv = await oLease.context.evaluate('window.__argv');
    assert.ok(Array.isArray(oArgv) && oArgv.includes('--orlok-extra'));
    await assert.rejects(() => orlokPool.acquire(), /max active contexts \(1\) reached/);
    await oLease.release();

    // Discovers orlok via $SISO_ORLOK_BIN
    const envOrlokSession = await createOrlokDriver({ env: { SISO_ORLOK_BIN: orlokBin }, home: dir }).launch();
    await envOrlokSession.close();

    // native-kit forwards launchOptions.extraFlags
    const nkPool = new ChromePoolDaemon({
      driver: createBrowserPoolDriver('native-kit', { bin: nkBin }),
      launchOptions: { extraFlags: ['--nk-extra'] },
    });
    t.after(() => nkPool.close());
    const nLease = await nkPool.acquire();
    assert.equal(nLease.driverKind, 'native-kit');
    const nArgv = await nLease.context.evaluate('window.__argv');
    assert.ok(Array.isArray(nArgv) && nArgv.includes('--nk-extra'));
    await nLease.release();

    // findChromiumBinary discovery order (named, newest headless shell, installed)
    const fakeHome = join(dir, 'fake-home');
    const shellDir = join(fakeHome, '.t3', 'tools', 'chrome-headless-shell', `${process.platform}-${process.arch}`);
    mkdirSync(join(shellDir, '128.0'), { recursive: true });
    mkdirSync(join(shellDir, '132.0'), { recursive: true });
    assert.equal(findChromiumBinary({ BEDROCK_CHROMIUM: '/opt/custom-chrome' }, fakeHome, () => false), '/opt/custom-chrome');
    for (const installed of [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ]) {
      assert.equal(findChromiumBinary({}, fakeHome, (p) => p === installed), installed);
    }
    assert.equal(findChromiumBinary({}, fakeHome, () => true), join(shellDir, '132.0', 'chrome-headless-shell'));
    assert.equal(findChromiumBinary({ PATH: pathBinDir }, fakeHome, () => true), join(pathBinDir, 'chrome-headless-shell'));
    assert.equal(findChromiumBinary({ SISO_CHROME_BIN: '/opt/first', BEDROCK_CHROMIUM: '/opt/custom-chrome' }, fakeHome, () => false), '/opt/first');
    assert.throws(() => findChromiumBinary({}, fakeHome, () => false), /name one in SISO_CHROME_BIN or BEDROCK_CHROMIUM/);
  });

  test('REAL Chrome: asBrowser() pages are phones or desktops, share nothing, and closing one view leaves the browser warm', async (t) => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      // Inline empty favicon so full Chrome (--headless=new on CI) never races an unsolicited GET /favicon.ico (`GET other`) into desktop.guard().
      const icon = '<link rel="icon" href="data:,">';
      const plain = `${icon}<meta name="viewport" content="width=device-width"><p>hi`;
      res.end(req.url === '/dialog' ? `${icon}<script>alert("stop"); document.title = "went on"</script>` : plain);
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const pool = new ChromePoolDaemon({ driver: createChromiumCdpDriver(), maxActiveContexts: 3 });
    t.after(async () => {
      await pool.close();
      server.closeAllConnections();
      server.close();
    });
    const at = server.address();
    if (at === null || typeof at === 'string') throw new Error('expected TCP address');
    const url = `http://127.0.0.1:${String(at.port)}/`;

    const first = pool.asBrowser();
    const second = pool.asBrowser();
    const [phone, desktop] = await Promise.all([
      first.newCdpPage({ width: 390, height: 844, mobile: true }),
      second.newCdpPage({ width: 1280, height: 800 }),
    ]);
    assert.deepEqual([await phone.open(url, 5000), await desktop.open(url, 5000)], [null, null]);
    assert.deepEqual([await phone.read('[innerWidth, screen.width]'), await desktop.read('innerWidth')], [[390, 390], 1280]);

    await phone.read('document.cookie = "who=phone"; localStorage.setItem("who", "phone"); true');
    assert.equal(await phone.read('document.cookie + localStorage.getItem("who")'), 'who=phonephone');
    assert.equal(await desktop.read('document.cookie + localStorage.getItem("who")'), 'null', 'nothing crosses to another visitor of the same address');

    assert.equal(await desktop.open(`${url}dialog`, 5000), null, 'a dialog does not hold the page up');
    assert.equal(await desktop.read('document.title'), 'went on');
    const asked: string[] = [];
    await desktop.guard((r) => { asked.push(`${r.method} ${r.kind}`); return false; });
    assert.match(String(await desktop.open(url, 5000)), /ERR_CONNECTION_FAILED/);
    assert.deepEqual(asked, ['GET document']);

    await first.close();
    assert.equal(pool.health().activeLeases, 1);
    await desktop.close();
    const again = await first.newCdpPage({ width: 390, height: 844, mobile: true });
    await again.open(url, 5000);
    assert.equal(await again.read('document.cookie + localStorage.getItem("who")'), 'null', 'the next visitor starts clean');
    await again.close();
    const { coldBoots, warmLeases, activeLeases, disposedContexts, isolationViolations } = pool.health();
    assert.deepEqual({ coldBoots, warmLeases, activeLeases, disposedContexts, isolationViolations },
      { coldBoots: 1, warmLeases: 3, activeLeases: 0, disposedContexts: 3, isolationViolations: 0 });
  });
});

test('chrome-pool-daemon: close() kills browser helper subprocesses and removes profileDir cleanly', async (t) => {
  const dir = makeTmp(t, 'chrome-pool-helper');
  const cdpBin = writePretendCdpBrowser(dir);
  const pidFile = join(dir, 'helper.pid');
  const profileFile = join(dir, 'profile.path');
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let helperPid = 0;
  t.after(() => {
    if (helperPid > 0 && alive(helperPid)) {
      try {
        process.kill(helperPid, 'SIGKILL');
      } catch {
        return;
      }
    }
  });

  const pool = new ChromePoolDaemon({
    driver: createBrowserPoolDriver('chromium-cdp', { bin: cdpBin, timeoutMs: 15_000 }),
    launchOptions: { env: { PRETEND_HELPER_PID_FILE: pidFile, PRETEND_PROFILE_FILE: profileFile } },
  });
  const lease = await pool.acquire({ testId: 'cleanup/helper' });
  const profileDir = readFileSync(profileFile, 'utf8').trim();
  helperPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(helperPid > 0, 'helper subprocess pid recorded');

  const defaultDir = join(profileDir, 'Default');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && (!existsSync(defaultDir) || readdirSync(defaultDir).length === 0)) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  assert.ok(existsSync(defaultDir) && readdirSync(defaultDir).length > 0, 'helper actively writing into profileDir/Default');

  await lease.release();
  await pool.close();
  assert.equal(existsSync(profileDir), false, 'profileDir removed after process group kill');

  const exitDeadline = Date.now() + 1000;
  while (Date.now() < exitDeadline && alive(helperPid)) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  assert.equal(alive(helperPid), false, 'helper subprocess terminated with browser process group');
});
