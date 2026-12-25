// Door for the persistent warm Chrome/CDP page-pool daemon (chromium-cdp, orlok, native-kit).
export {
  assertCleanContextIsolation,
  ChromePoolDaemon,
  createBrowserPoolDriver,
  createChromiumCdpDriver,
  createNativeKitDriver,
  createOrlokDriver,
  findChromiumBinary,
  IsolationLeakError,
} from './chrome-pool-daemon.ts';
export type {
  BrowserDriverKind,
  BrowserPoolDriver,
  ChromePoolHealth,
  ChromePoolOptions,
  ContextCreateOptions,
  ContextLease,
  ContextStateSnapshot,
  DriverSession,
  IsolatedContextHandle,
  PoolCookie,
  ViewportSize,
  VirtualTimeOptions,
  VirtualTimeState,
} from './chrome-pool-daemon.ts';
