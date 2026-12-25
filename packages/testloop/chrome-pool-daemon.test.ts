// Tests for chrome-pool-daemon: real CDP pipe protocol, warm pool reuse, virtual-time hook,
// multi-driver support (chromium-cdp, orlok, native-kit), and planted cross-test cookie/localStorage leak rejection.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
 * Simulates real isolated BrowserContexts with separate cookie jars, localStorage/sessionStorage maps,
 * and Emulation.setVirtualTimePolicy tracking.
 */
function writePretendCdpBrowser(dir: string, name = 'pretend-cdp'): string {
  const binPath = join(dir, name);
  const script = `#!${process.execPath}
'use strict';
const { createReadStream, createWriteStream } = require('node:fs');

const out = createWriteStream('', { fd: 4 });
const send = (msg) => out.write(JSON.stringify(msg) + '\\0');

let ctxSeq = 0;
let targetSeq = 0;
let sessionSeq = 0;
const contexts = new Map();
const sessions = new Map();

function ensureCtx(ctxId) {
  let c = contexts.get(ctxId);
  if (!c) {
    c = { cookies: [], localStorage: {}, sessionStorage: {}, virtualTimeCalls: [] };
    contexts.set(ctxId, c);
  }
  return c;
}

function handle({ id, method, params = {}, sessionId }) {
  if (method === 'Browser.getVersion') {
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
  if (method === 'Page.navigate') {
    send({ id, result: { loaderId: params.url } });
    send({ method: 'Page.lifecycleEvent', sessionId, params: { name: 'DOMContentLoaded', loaderId: params.url } });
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
    const setMatch = /^localStorage\\.setItem\\((.+),\\s*(.+)\\)$/.exec(expr);
    if (setMatch) {
      ctx.localStorage[JSON.parse(setMatch[1])] = JSON.parse(setMatch[2]);
      send({ id, result: { result: { value: undefined } } });
      return;
    }
    if (expr.includes('localStorage.clear()')) {
      ctx.localStorage = {};
      ctx.sessionStorage = {};
      send({ id, result: { result: { value: undefined } } });
      return;
    }
    if (expr.includes('localStorage.length')) {
      send({ id, result: { result: { value: { ...ctx.localStorage } } } });
      return;
    }
    if (expr.includes('sessionStorage.length')) {
      send({ id, result: { result: { value: { ...ctx.sessionStorage } } } });
      return;
    }
    if (expr === 'window.__vtCalls') {
      send({ id, result: { result: { value: ctx.virtualTimeCalls } } });
      return;
    }
    send({ id, result: { result: { value: expr } } });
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

/** Creates a deliberately leaky driver that fails to isolate cookies, localStorage, or contextIds across tests. */
function makeLeakyDriver(mode: 'cookie-leak' | 'localstorage-leak' | 'duplicate-context-id'): BrowserPoolDriver {
  const sharedCookies: PoolCookie[] = [];
  const sharedLocalStorage: Record<string, string> = {};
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
          const handle: IsolatedContextHandle = {
            contextId,
            targetId: `t-${contextId}`,
            sessionId: `s-${contextId}`,
            viewport: opts.viewport,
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
                sessionStorage: {},
              });
            },
            clearStorage(): Promise<void> {
              // Deliberately fails to clear leaked state on release so the next test catches it.
              return Promise.resolve();
            },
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
  test('warm persistent browser boots ONCE across 5 E2E leases with strict per-test cookie & localStorage isolation + virtual time', async (t) => {
    const dir = makeTmp(t, 'chrome-pool-warm');
    const cdpBin = writePretendCdpBrowser(dir);
    const defaultViewport: ViewportSize = { width: 390, height: 844 };
    const poolOpts: ChromePoolOptions = {
      driver: createChromiumCdpDriver({ bin: cdpBin }),
      defaultViewport,
      virtualTime: { policy: 'pauseIfNetworkFetchesPending', budgetMs: 500, initialVirtualTimeEpochMs: 1_700_000_000_000 },
    };
    const pool = new ChromePoolDaemon(poolOpts);
    t.after(() => pool.close());

    // Test 1: cold boot, sets cookie + localStorage + advances virtual time
    const lease1: ContextLease = await pool.acquire({ testId: 'suite-1/login' });
    const expectedKind: BrowserDriverKind = 'chromium-cdp';
    assert.equal(lease1.warmHit, false);
    assert.equal(lease1.driverKind, expectedKind);
    assert.equal(await lease1.context.navigate('http://127.0.0.1:4173/login'), null);
    await lease1.context.setCookie({ name: 'session_id', value: 'secret-test-1', domain: '127.0.0.1' });
    await lease1.context.setLocalStorage('auth_token', 'jwt-from-test-1');
    assert.equal((await lease1.context.getCookies()).length, 1);
    assert.equal((await lease1.context.getLocalStorage())['auth_token'], 'jwt-from-test-1');

    assert.equal(lease1.virtualTime?.enabled, true);
    assert.equal(lease1.virtualTime?.virtualTimeMs, 1_700_000_000_000);
    const vt2 = await lease1.context.advanceVirtualTime(2500);
    assert.equal(vt2.virtualTimeMs, 1_700_000_002_500);
    assert.equal(vt2.ticks, 2);
    await assert.rejects(() => lease1.context.advanceVirtualTime(-10), /non-negative ms/);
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
    assert.equal(health.coldBoots, 1);
    assert.equal(health.warmLeases, 5);
    assert.equal(health.activeLeases, 0);
    assert.equal(health.disposedContexts, 5);
    assert.equal(health.isolationViolations, 0);
    assert.ok(health.averageAcquireMs >= 0);

    await pool.close();
    assert.equal(pool.health().closed, true);
    await assert.rejects(() => pool.acquire(), /daemon is closed/);
  });

  test('PLANTED cross-test cookie leak, localStorage leak, and duplicate contextId are ALL caught and rejected with IsolationLeakError', async (t) => {
    // 1. Planted cookie leak across tests
    const cookiePool = new ChromePoolDaemon({ driver: makeLeakyDriver('cookie-leak') });
    t.after(() => cookiePool.close());
    const c1 = await cookiePool.acquire({ testId: 'test-1' });
    await c1.context.setCookie({ name: 'session_cookie', value: 'leaked-secret', domain: 'localhost' });
    await c1.release();

    await assert.rejects(
      () => cookiePool.acquire({ testId: 'test-2' }),
      (err: unknown) => {
        assert.ok(err instanceof IsolationLeakError);
        assert.deepEqual(err.leakedCookies, ['session_cookie']);
        assert.deepEqual(err.leakedLocalStorageKeys, []);
        return true;
      },
    );
    assert.equal(cookiePool.health().isolationViolations, 1);
    assert.equal(cookiePool.health().activeLeases, 0);

    // 2. Planted localStorage leak across tests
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

    // 3. Planted duplicate active browserContextId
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

  test('driver abstraction supports chromium-cdp, orlok, and native-kit; missing binaries fail closed; maxActiveContexts enforced', async (t) => {
    const dir = makeTmp(t, 'chrome-pool-drivers');
    const cdpBin = writePretendCdpBrowser(dir, 'orlok');
    const nkBin = writePretendCdpBrowser(dir, 'native-kit');

    const missingOrlok = createOrlokDriver({ env: { PATH: '' }, home: dir });
    await assert.rejects(() => missingOrlok.launch(), /binary "orlok" is MISSING/);

    const missingNativeKit = createNativeKitDriver({ env: { PATH: '' }, home: dir });
    await assert.rejects(() => missingNativeKit.launch(), /binary "native-kit" is MISSING/);

    const orlokPool = new ChromePoolDaemon({
      driver: createBrowserPoolDriver('orlok', { bin: cdpBin }),
      maxActiveContexts: 1,
    });
    t.after(() => orlokPool.close());
    const oLease = await orlokPool.acquire();
    assert.equal(oLease.driverKind, 'orlok');
    await assert.rejects(() => orlokPool.acquire(), /max active contexts \(1\) reached/);
    await oLease.release();

    const nkPool = new ChromePoolDaemon({
      driver: createBrowserPoolDriver('native-kit', { bin: nkBin }),
    });
    t.after(() => nkPool.close());
    const nLease = await nkPool.acquire();
    assert.equal(nLease.driverKind, 'native-kit');
    await nLease.release();

    // findChromiumBinary discovery order
    const fakeHome = join(dir, 'fake-home');
    const shellDir = join(fakeHome, '.t3', 'tools', 'chrome-headless-shell', 'x64');
    mkdirSync(join(shellDir, '128.0'), { recursive: true });
    mkdirSync(join(shellDir, '132.0'), { recursive: true });
    assert.equal(findChromiumBinary({ SISO_CHROMIUM: '/opt/custom-chrome' }, fakeHome, () => false), '/opt/custom-chrome');
    assert.equal(
      findChromiumBinary({}, fakeHome, (p) => p.startsWith(fakeHome)),
      join(shellDir, '132.0', 'chrome-headless-shell'),
    );
    assert.throws(() => findChromiumBinary({}, fakeHome, () => false), /set SISO_CHROMIUM/);
  });
});
