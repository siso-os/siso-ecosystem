// chrome-pool-daemon: persistent warm browser/CDP page-pool manager with virtual-time hook,
// multi-driver abstraction (chromium-cdp, orlok, native-kit), and strict per-test BrowserContext/storage/cookie isolation.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type BrowserDriverKind = 'chromium-cdp' | 'orlok' | 'native-kit';

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
  /** Lay the page out as a phone does (viewport meta tag, overlay scrollbars). Default: false. */
  readonly mobile?: boolean | undefined;
}

export interface PoolCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path?: string | undefined;
}

type VirtualTimePolicy = 'advance' | 'pause' | 'pauseIfNetworkFetchesPending';

export interface VirtualTimeOptions {
  readonly policy: VirtualTimePolicy;
  readonly budgetMs: number;
  readonly initialVirtualTimeEpochMs?: number | undefined;
  readonly warpClockShmPath?: string | undefined;
  readonly warpClockLibPath?: string | undefined;
}

export interface VirtualTimeState {
  readonly enabled: boolean;
  readonly policy: VirtualTimePolicy;
  readonly virtualTimeMs: number;
  readonly budgetMs: number;
  readonly ticks: number;
}

export interface ContextStateSnapshot {
  readonly cookies: readonly PoolCookie[];
  readonly localStorage: Readonly<Record<string, string>>;
  readonly sessionStorage: Readonly<Record<string, string>>;
}

interface DriverCapabilities {
  readonly cdp: boolean;
  readonly browserContexts: boolean;
  readonly virtualTime: boolean;
  readonly storageInspection: boolean;
}

interface DriverLaunchOptions {
  readonly viewport?: ViewportSize | undefined;
  readonly timeoutMs?: number | undefined;
  readonly extraFlags?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface ContextCreateOptions {
  readonly viewport: ViewportSize;
  readonly virtualTime?: VirtualTimeOptions | undefined;
  readonly origin?: string | undefined;
}

export interface IsolatedContextHandle {
  readonly contextId: string;
  readonly targetId: string;
  readonly sessionId: string;
  readonly viewport: ViewportSize;
  /** Send any CDP command on this page's session and wait for its answer. */
  send(method: string, params?: CdpFields): Promise<CdpFields>;
  /** Send without waiting, for a page that may have dropped the request by itself. */
  say(method: string, params?: CdpFields): void;
  /** Hear every CDP event of this page's session. Returns the way to stop. */
  onEvent(fn: (method: string, params: CdpFields) => void): () => void;
  navigate(url: string, timeoutMs?: number): Promise<string | null>;
  evaluate(expression: string): Promise<unknown>;
  setCookie(cookie: PoolCookie): Promise<void>;
  getCookies(): Promise<readonly PoolCookie[]>;
  setLocalStorage(key: string, value: string): Promise<void>;
  getLocalStorage(): Promise<Readonly<Record<string, string>>>;
  installVirtualTime(opts: VirtualTimeOptions): Promise<VirtualTimeState>;
  advanceVirtualTime(ms: number): Promise<VirtualTimeState>;
  snapshotState(): Promise<ContextStateSnapshot>;
  clearStorage(): Promise<void>;
}

export interface DriverSession {
  readonly driverKind: BrowserDriverKind;
  readonly pid: number | null;
  readonly startedAtMs: number;
  readonly capabilities: DriverCapabilities;
  createContext(opts: ContextCreateOptions): Promise<IsolatedContextHandle>;
  disposeContext(contextId: string): Promise<void>;
  health(): Promise<boolean>;
  close(): Promise<void>;
}

export interface BrowserPoolDriver {
  readonly kind: BrowserDriverKind;
  readonly id: string;
  launch(opts?: DriverLaunchOptions): Promise<DriverSession>;
}

interface PipeDriverOptions {
  readonly bin?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly home?: string | undefined;
  readonly exists?: ((filePath: string) => boolean) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ChromePoolOptions {
  readonly driver: BrowserPoolDriver;
  readonly defaultViewport?: ViewportSize | undefined;
  readonly maxActiveContexts?: number | undefined;
  readonly virtualTime?: VirtualTimeOptions | undefined;
  readonly launchOptions?: DriverLaunchOptions | undefined;
}

interface AcquireContextOptions {
  readonly viewport?: ViewportSize | undefined;
  readonly virtualTime?: VirtualTimeOptions | undefined;
  readonly testId?: string | undefined;
}

export interface ContextLease {
  readonly leaseId: string;
  readonly testId: string | null;
  readonly driverKind: BrowserDriverKind;
  readonly context: IsolatedContextHandle;
  readonly acquiredAtMs: number;
  readonly acquireMs: number;
  readonly warmHit: boolean;
  readonly virtualTime: VirtualTimeState | null;
  release(): Promise<void>;
}

interface PooledRequest { readonly url: string; readonly method: string; readonly kind: string }

/** A pooled page with the methods of ui-verify's `CdpPage`. */
interface PooledPage {
  guard(pass: (r: PooledRequest) => boolean): Promise<void>;
  open(url: string, limitMs: number): Promise<string | null>;
  wait(ms: number): Promise<void>;
  read(expression: string): Promise<unknown>;
  close(): Promise<void>;
  send(method: string, params?: CdpFields): Promise<CdpFields>;
  say(method: string, params?: CdpFields): void;
  on(event: string, fn: (params: CdpFields) => void): () => void;
  once(event: string, limitMs: number): Promise<CdpFields>;
}

/** The pool with the methods of ui-verify's `Browser`, for whatever takes one. */
interface PooledBrowser {
  newPage(size: ViewportSize): Promise<PooledPage>;
  newCdpPage(size: ViewportSize): Promise<PooledPage>;
  close(): Promise<void>;
}

export interface ChromePoolHealth {
  readonly started: boolean;
  readonly closed: boolean;
  readonly driverKind: BrowserDriverKind;
  readonly pid: number | null;
  readonly coldBoots: number;
  readonly coldBootMs: number;
  readonly warmLeases: number;
  readonly activeLeases: number;
  readonly disposedContexts: number;
  readonly isolationViolations: number;
  readonly averageAcquireMs: number;
}

/** Thrown whenever a newly acquired BrowserContext carries leaked cookies, storage, or a reused contextId. */
export class IsolationLeakError extends Error {
  readonly contextId: string;
  readonly leakedCookies: readonly string[];
  readonly leakedLocalStorageKeys: readonly string[];
  readonly leakedSessionStorageKeys: readonly string[];

  constructor(
    contextId: string,
    leakedCookies: readonly string[],
    leakedLocalStorageKeys: readonly string[],
    leakedSessionStorageKeys: readonly string[],
    detail?: string,
  ) {
    const parts: string[] = [];
    if (leakedCookies.length > 0) parts.push(`cookies=[${leakedCookies.join(',')}]`);
    if (leakedLocalStorageKeys.length > 0) parts.push(`localStorage=[${leakedLocalStorageKeys.join(',')}]`);
    if (leakedSessionStorageKeys.length > 0) parts.push(`sessionStorage=[${leakedSessionStorageKeys.join(',')}]`);
    if (detail !== undefined && detail !== '') parts.push(detail);
    super(`chrome-pool isolation violation on context "${contextId}": ${parts.join(' ')}`);
    this.name = 'IsolationLeakError';
    this.contextId = contextId;
    this.leakedCookies = leakedCookies;
    this.leakedLocalStorageKeys = leakedLocalStorageKeys;
    this.leakedSessionStorageKeys = leakedSessionStorageKeys;
  }
}

const DEFAULT_VIEWPORT: ViewportSize = { width: 1280, height: 720 };
const CHROME_INSTALLED = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const HEADLESS_SHELL = 'chrome-headless-shell';
const namesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
const newestFirst = (names: readonly string[]): string[] => names.toSorted((a, b) => b.localeCompare(a, 'en', { numeric: true }));

/** Headless-shell places for this machine: PATH, then the newest that T3 Code, Puppeteer or Playwright keeps. It is also ui-verify's `findChrome`. */
function headlessShells(env: Readonly<Record<string, string | undefined>>, home: string): string[] {
  const t3 = join(home, '.t3', 'tools', HEADLESS_SHELL, `${process.platform}-${process.arch}`);
  const puppeteer = join(home, '.cache', 'puppeteer', HEADLESS_SHELL);
  const playwright = [join(home, '.cache', 'ms-playwright'), join(home, 'Library', 'Caches', 'ms-playwright')];
  return [
    ...(env['PATH'] ?? '').split(delimiter).filter((d) => d !== '').map((d) => join(d, HEADLESS_SHELL)),
    ...newestFirst(namesIn(t3)).map((v) => join(t3, v, HEADLESS_SHELL)),
    ...newestFirst(namesIn(puppeteer)).flatMap((v) => namesIn(join(puppeteer, v)).map((build) => join(puppeteer, v, build, HEADLESS_SHELL))),
    ...playwright.flatMap((dir) => newestFirst(namesIn(dir).filter((v) => v.startsWith('chromium_headless_shell-')))
      .flatMap((v) => namesIn(join(dir, v)).flatMap((build) => [join(dir, v, build, HEADLESS_SHELL), join(dir, v, build, 'headless_shell')]))),
  ];
}

/** Discovers a Chromium binary: SISO_CHROME_BIN, BEDROCK_CHROMIUM, a headless shell, then the installed locations. */
export function findChromiumBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  there: (p: string) => boolean = existsSync,
): string {
  const named = [env['SISO_CHROME_BIN'], env['BEDROCK_CHROMIUM']].find((v) => v !== undefined && v.trim() !== '');
  if (named !== undefined) return named.trim();
  const found = [...headlessShells(env, home), ...CHROME_INSTALLED].find(there);
  if (found === undefined) {
    throw new Error('chrome-pool: no Chrome or Chromium found: name one in SISO_CHROME_BIN or BEDROCK_CHROMIUM');
  }
  return found;
}

function findNamedBinary(
  binName: string,
  envKey: string,
  opts: PipeDriverOptions = {},
): string {
  const there = opts.exists ?? existsSync;
  if (opts.bin !== undefined && opts.bin.trim() !== '') {
    if (!there(opts.bin)) throw new Error(`chrome-pool(${binName}): configured binary not found at ${opts.bin}`);
    return opts.bin;
  }
  const env = opts.env ?? process.env;
  const fromEnv = env[envKey]?.trim() ?? '';
  if (fromEnv !== '') {
    if (!there(fromEnv)) throw new Error(`chrome-pool(${binName}): ${envKey} binary not found at ${fromEnv}`);
    return fromEnv;
  }
  const home = opts.home ?? homedir();
  const candidates = [
    join(home, '.local', 'bin', binName),
    ...(env['PATH'] ?? '').split(delimiter).filter((d) => d !== '').map((d) => join(d, binName)),
  ];
  const found = candidates.find(there);
  if (found === undefined) {
    throw new Error(`chrome-pool(${binName}): binary "${binName}" is MISSING; set ${envKey} or install into ~/.local/bin/${binName}`);
  }
  return found;
}

type CdpFields = Readonly<Record<string, unknown>>;
interface CdpWire {
  ask(method: string, params?: CdpFields, sessionId?: string): Promise<CdpFields>;
  say(method: string, params: CdpFields, sessionId?: string): void;
  readonly ears: Map<string, (method: string, params: CdpFields) => void>;
  end(why: string): void;
  readonly ended: () => boolean;
}

const asText = (v: unknown): string => (typeof v === 'string' ? v : '');
const asFields = (v: unknown): CdpFields => (isRecord(v) ? v : {});

function openCdpWire(write: Writable, read: Readable, limitMs: number): CdpWire {
  let nextId = 0;
  let endedWhy = '';
  let rest = '';
  const pending = new Map<number, { readonly ok: (v: CdpFields) => void; readonly no: (e: Error) => void }>();
  const ears: CdpWire['ears'] = new Map();

  const end = (why: string): void => {
    endedWhy ||= why;
    for (const waiter of pending.values()) waiter.no(new Error(endedWhy));
    pending.clear();
  };

  const hear = (line: string): void => {
    if (line.trim() === '') return;
    const msg = asFields(parseJson(line));
    if (typeof msg['id'] !== 'number') {
      ears.get(asText(msg['sessionId']))?.(asText(msg['method']), asFields(msg['params']));
      return;
    }
    const waiter = pending.get(msg['id']);
    pending.delete(msg['id']);
    if (isRecord(msg['error'])) waiter?.no(new Error(asText(msg['error']['message']) || 'CDP error'));
    else waiter?.ok(asFields(msg['result']));
  };

  read.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = `${rest}${chunk}`.split('\0');
    rest = lines.pop() ?? '';
    for (const line of lines) hear(line);
  });
  write.on('error', (e) => {
    end(`CDP pipe write failed: ${e.message}`);
  });

  const send = (id: number, method: string, params: CdpFields, sessionId?: string): void => {
    write.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  };

  return {
    ears,
    end,
    say: (method, params, sessionId) => {
      if (endedWhy === '') send(++nextId, method, params, sessionId);
    },
    ended: () => endedWhy !== '',
    ask: (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        if (endedWhy !== '') {
          reject(new Error(endedWhy));
          return;
        }
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP did not answer ${method} within ${String(limitMs)} ms`));
        }, limitMs);
        pending.set(id, {
          ok: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          no: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        send(id, method, params, sessionId);
      }),
  };
}

function parseCookiesFromCdp(raw: unknown): PoolCookie[] {
  if (!Array.isArray(raw)) return [];
  const out: PoolCookie[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = asText(item['name']);
    if (name === '') continue;
    out.push({
      name,
      value: asText(item['value']),
      domain: asText(item['domain']),
      path: typeof item['path'] === 'string' ? item['path'] : '/',
    });
  }
  return out;
}

function parseStorageMap(raw: unknown): Readonly<Record<string, string>> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** A page with no origin of its own (about:blank, data:) refuses storage: there is none to leak or to clear. Any other failure still throws. */
const NO_STORAGE_HERE = "if (e.name !== 'SecurityError') throw e;";

const CDP_BASE_FLAGS = [
  '--headless',
  '--remote-debugging-pipe',
  '--no-first-run',
  '--no-default-browser-check',
  '--mute-audio',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-extensions',
  '--disable-sync',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-site-isolation-trials', // a frame from another company then stays in the page's own process, where its requests are seen
];

function stopChildProcess(child: ChildProcess): void {
  if (process.platform !== 'win32' && child.pid !== undefined && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      child.kill('SIGKILL');
      return;
    }
  }
  child.kill('SIGKILL');
}

const removeProfileDir = (profileDir: string): Promise<void> =>
  rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

async function launchCdpPipeSession(
  driverKind: BrowserDriverKind,
  binPath: string,
  baseFlags: readonly string[],
  launchOpts: DriverLaunchOptions = {},
): Promise<DriverSession> {
  const startedAtMs = Date.now();
  const limitMs = launchOpts.timeoutMs ?? 30_000;
  const profileDir = mkdtempSync(join(tmpdir(), `siso-${driverKind}-`));
  const flags = [...baseFlags, ...(launchOpts.extraFlags ?? []), `--user-data-dir=${profileDir}`];
  const child = spawn(binPath, flags, {
    env: { ...process.env, ...launchOpts.env },
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  const [, , , write, read] = child.stdio;
  if (!(write instanceof Writable && read instanceof Readable)) {
    stopChildProcess(child);
    await removeProfileDir(profileDir);
    throw new Error(`chrome-pool(${driverKind}): no CDP pipe`);
  }
  const wire = openCdpWire(write, read, limitMs);
  let lastStderr = '';
  child.stderr?.setEncoding('utf8').on('data', (s: string) => {
    lastStderr = s.trim().split('\n').at(-1) ?? lastStderr;
  });
  const exited = new Promise<void>((resolve) => {
    child.once('error', (e) => {
      wire.end(`${driverKind} failed to start: ${e.message}`);
      resolve();
    });
    child.once('exit', (code) => {
      wire.end(`${driverKind} exited (${String(code ?? 'killed')}): ${lastStderr}`);
      resolve();
    });
  });

  const close = async (): Promise<void> => {
    stopChildProcess(child);
    await exited;
    await removeProfileDir(profileDir);
  };

  try {
    await wire.ask('Browser.getVersion');
  } catch (e) {
    await close();
    throw e;
  }

  return {
    driverKind,
    pid: child.pid ?? null,
    startedAtMs,
    capabilities: { cdp: true, browserContexts: true, virtualTime: true, storageInspection: true },
    async createContext(ctxOpts: ContextCreateOptions): Promise<IsolatedContextHandle> {
      const ctxRes = await wire.ask('Target.createBrowserContext', { disposeOnDetach: true });
      const contextId = asText(ctxRes['browserContextId']);
      if (contextId === '') throw new Error(`chrome-pool(${driverKind}): Target.createBrowserContext returned empty browserContextId`);
      const targetRes = await wire.ask('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
      const targetId = asText(targetRes['targetId']);
      const attachRes = await wire.ask('Target.attachToTarget', { targetId, flatten: true });
      const sessionId = asText(attachRes['sessionId']);
      const ready = new Set<string>();
      let onOpened: () => void = () => undefined;
      const listeners = new Set<(method: string, params: CdpFields) => void>();

      wire.ears.set(sessionId, (method, p) => {
        for (const fn of listeners) fn(method, p);
        if (method === 'Page.lifecycleEvent' && p['name'] === 'DOMContentLoaded') {
          ready.add(asText(p['loaderId']));
          onOpened();
        }
      });

      await wire.ask('Page.enable', {}, sessionId);
      await Promise.all([
        wire.ask('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId),
        wire.ask(
          'Emulation.setDeviceMetricsOverride',
          { width: ctxOpts.viewport.width, height: ctxOpts.viewport.height, deviceScaleFactor: 1, mobile: ctxOpts.viewport.mobile === true },
          sessionId,
        ),
      ]);

      let vtState: VirtualTimeState = {
        enabled: false,
        policy: 'advance',
        virtualTimeMs: 0,
        budgetMs: 0,
        ticks: 0,
      };

      const evaluate = async (expression: string): Promise<unknown> => {
        const res = await wire.ask('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
        if (res['exceptionDetails'] !== undefined) {
          throw new Error(`chrome-pool(${driverKind}): eval failed: ${asText(asFields(res['exceptionDetails'])['text'])}`);
        }
        return asFields(res['result'])['value'];
      };

      const readStorageObj = async (which: 'localStorage' | 'sessionStorage'): Promise<Readonly<Record<string, string>>> => {
        const script = [
          '(() => { const out = {}; try {',
          `for (let i = 0; i < ${which}.length; i++) {`,
          `const k = ${which}.key(i);`,
          `if (k !== null) out[k] = ${which}.getItem(k) ?? '';`,
          `} } catch (e) { ${NO_STORAGE_HERE} } return out; })()`,
        ].join(' ');
        const val = await evaluate(script);
        return parseStorageMap(val);
      };

      const handle: IsolatedContextHandle = {
        contextId,
        targetId,
        sessionId,
        viewport: ctxOpts.viewport,
        send: (method, params = {}) => wire.ask(method, params, sessionId),
        say: (method, params = {}) => {
          wire.say(method, params, sessionId);
        },
        onEvent(fn) {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
        async navigate(url: string, timeoutMs = 15_000): Promise<string | null> {
          const nav = await wire.ask('Page.navigate', { url }, sessionId);
          if (asText(nav['errorText']) !== '') return asText(nav['errorText']);
          const loaderId = asText(nav['loaderId']);
          return new Promise<string | null>((resolve) => {
            const timer = setTimeout(() => {
              resolve(`navigation timeout after ${String(timeoutMs)} ms`);
            }, timeoutMs);
            onOpened = () => {
              if (ready.has(loaderId)) {
                clearTimeout(timer);
                resolve(null);
              }
            };
            onOpened();
          });
        },
        evaluate,
        async setCookie(cookie: PoolCookie): Promise<void> {
          await wire.ask(
            'Network.setCookie',
            { name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path ?? '/' },
            sessionId,
          );
        },
        async getCookies(): Promise<readonly PoolCookie[]> {
          const res = await wire.ask('Network.getCookies', {}, sessionId);
          return parseCookiesFromCdp(res['cookies']);
        },
        async setLocalStorage(key: string, value: string): Promise<void> {
          await evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`);
        },
        getLocalStorage: () => readStorageObj('localStorage'),
        async installVirtualTime(vtOpts: VirtualTimeOptions): Promise<VirtualTimeState> {
          const params: Record<string, unknown> = {
            policy: vtOpts.policy,
            budget: vtOpts.budgetMs,
          };
          if (vtOpts.initialVirtualTimeEpochMs !== undefined) {
            params['initialVirtualTime'] = vtOpts.initialVirtualTimeEpochMs / 1000;
          }
          await wire.ask('Emulation.setVirtualTimePolicy', params, sessionId);
          vtState = {
            enabled: true,
            policy: vtOpts.policy,
            virtualTimeMs: vtOpts.initialVirtualTimeEpochMs ?? 0,
            budgetMs: vtOpts.budgetMs,
            ticks: vtState.ticks + 1,
          };
          return vtState;
        },
        async advanceVirtualTime(ms: number): Promise<VirtualTimeState> {
          if (ms < 0 || !Number.isFinite(ms)) throw new Error(`chrome-pool: advanceVirtualTime requires non-negative ms (got ${String(ms)})`);
          await wire.ask('Emulation.setVirtualTimePolicy', { policy: vtState.policy, budget: ms }, sessionId);
          vtState = {
            enabled: true,
            policy: vtState.policy,
            virtualTimeMs: vtState.virtualTimeMs + ms,
            budgetMs: ms,
            ticks: vtState.ticks + 1,
          };
          return vtState;
        },
        async snapshotState(): Promise<ContextStateSnapshot> {
          const [cookies, localStorage, sessionStorage] = await Promise.all([
            handle.getCookies(),
            readStorageObj('localStorage'),
            readStorageObj('sessionStorage'),
          ]);
          return { cookies, localStorage, sessionStorage };
        },
        async clearStorage(): Promise<void> {
          await Promise.all([
            wire.ask('Network.clearBrowserCookies', {}, sessionId),
            evaluate(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch (e) { ${NO_STORAGE_HERE} } })()`),
          ]);
        },
      };

      return handle;
    },
    async disposeContext(contextId: string): Promise<void> {
      await wire.ask('Target.disposeBrowserContext', { browserContextId: contextId });
    },
    async health(): Promise<boolean> {
      if (wire.ended()) return false;
      try {
        await wire.ask('Browser.getVersion');
        return true;
      } catch {
        return false;
      }
    },
    close,
  };
}

/** Driver 1: Real Chromium/Chrome headless CDP over `--remote-debugging-pipe`. */
export function createChromiumCdpDriver(opts: PipeDriverOptions = {}): BrowserPoolDriver {
  return {
    kind: 'chromium-cdp',
    id: 'chromium-cdp',
    async launch(launchOpts?: DriverLaunchOptions): Promise<DriverSession> {
      const bin = opts.bin ?? findChromiumBinary(opts.env, opts.home, opts.exists);
      return launchCdpPipeSession('chromium-cdp', bin, CDP_BASE_FLAGS, {
        ...launchOpts,
        timeoutMs: launchOpts?.timeoutMs ?? opts.timeoutMs,
      });
    },
  };
}

/** Driver 2: `orlok` CDP-compatible headless browser daemon driver (fail-closed if missing). */
export function createOrlokDriver(opts: PipeDriverOptions = {}): BrowserPoolDriver {
  return {
    kind: 'orlok',
    id: 'orlok',
    async launch(launchOpts?: DriverLaunchOptions): Promise<DriverSession> {
      const bin = findNamedBinary('orlok', 'SISO_ORLOK_BIN', opts);
      return launchCdpPipeSession('orlok', bin, ['--headless', '--remote-debugging-pipe'], {
        ...launchOpts,
        timeoutMs: launchOpts?.timeoutMs ?? opts.timeoutMs,
      });
    },
  };
}

/** Driver 3: `native-kit` headless driver with CDP/virtual-time bridge (fail-closed if missing). */
export function createNativeKitDriver(opts: PipeDriverOptions = {}): BrowserPoolDriver {
  return {
    kind: 'native-kit',
    id: 'native-kit',
    async launch(launchOpts?: DriverLaunchOptions): Promise<DriverSession> {
      const bin = findNamedBinary('native-kit', 'SISO_NATIVE_KIT_BIN', opts);
      return launchCdpPipeSession('native-kit', bin, ['--headless', '--remote-debugging-pipe'], {
        ...launchOpts,
        timeoutMs: launchOpts?.timeoutMs ?? opts.timeoutMs,
      });
    },
  };
}

/** Selects and instantiates one of the supported browser pool drivers. */
export function createBrowserPoolDriver(kind: BrowserDriverKind, opts: PipeDriverOptions = {}): BrowserPoolDriver {
  switch (kind) {
    case 'chromium-cdp':
      return createChromiumCdpDriver(opts);
    case 'orlok':
      return createOrlokDriver(opts);
    case 'native-kit':
      return createNativeKitDriver(opts);
    default: {
      const unreachable: never = kind;
      throw new Error(`chrome-pool: unsupported driver kind "${String(unreachable)}"`);
    }
  }
}

/** Audits that a fresh BrowserContext contains zero pre-existing cookies, localStorage, or sessionStorage. */
export async function assertCleanContextIsolation(
  context: IsolatedContextHandle,
  activeContextIds: ReadonlySet<string>,
): Promise<void> {
  if (activeContextIds.has(context.contextId)) {
    throw new IsolationLeakError(context.contextId, [], [], [], 'duplicate browserContextId reused while active');
  }
  const snap = await context.snapshotState();
  const leakedCookies = snap.cookies.map((c) => c.name);
  const leakedLocal = Object.keys(snap.localStorage);
  const leakedSession = Object.keys(snap.sessionStorage);
  if (leakedCookies.length > 0 || leakedLocal.length > 0 || leakedSession.length > 0) {
    throw new IsolationLeakError(context.contextId, leakedCookies, leakedLocal, leakedSession);
  }
}

const NO_WORKERS = 'if (navigator.serviceWorker) navigator.serviceWorker.register = () => new Promise(() => {});';

/** A leased context as a page that acts like ui-verify's own: workers off, dialogs dismissed, every request guardable. */
async function pooledPage(context: IsolatedContextHandle, close: () => Promise<void>): Promise<PooledPage> {
  const listeners = new Map<string, Set<(params: CdpFields) => void>>();
  let pass: (r: PooledRequest) => boolean = () => true;
  let guarded = false;
  const on = (event: string, fn: (params: CdpFields) => void): (() => void) => {
    const set = listeners.get(event) ?? new Set<(params: CdpFields) => void>();
    listeners.set(event, set.add(fn));
    return () => {
      set.delete(fn);
    };
  };
  context.onEvent((method, p) => {
    const heard = [...(listeners.get(method) ?? [])];
    for (const fn of heard) fn(p);
    if (method === 'Fetch.requestPaused' && (guarded || heard.length === 0)) {
      const r = asFields(p['request']);
      const through = pass({ url: asText(r['url']), method: asText(r['method']), kind: asText(p['resourceType']).toLowerCase() });
      if (through) context.say('Fetch.continueRequest', { requestId: p['requestId'] });
      else context.say('Fetch.failRequest', { requestId: p['requestId'], errorReason: 'ConnectionFailed' });
    } else if (method === 'Page.javascriptDialogOpening' && heard.length === 0) {
      context.say('Page.handleJavaScriptDialog', { accept: false }); // it stops the whole page
    }
  });
  await context.send('Page.addScriptToEvaluateOnNewDocument', { source: NO_WORKERS });
  return {
    send: (method, params) => context.send(method, params),
    say: (method, params) => {
      context.say(method, params);
    },
    on,
    once: (event, limitMs) => new Promise<CdpFields>((resolve, reject) => {
      const off = on(event, (p) => {
        clearTimeout(timer);
        off();
        resolve(p);
      });
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Chrome did not emit ${event} in ${String(limitMs)} ms`));
      }, limitMs);
    }),
    async guard(decide) {
      guarded = true;
      pass = decide;
      await context.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    },
    open: (url, limitMs) => context.navigate(url, limitMs),
    wait: (ms) => new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
    async read(expression) {
      const answer = await context.send('Runtime.evaluate', { expression, returnByValue: true }).catch((e: unknown): CdpFields => {
        if (e instanceof Error && /context|navigated/.test(e.message)) return {}; // the page is moving to another address
        throw e;
      });
      const thrown = answer['exceptionDetails'];
      if (thrown !== undefined) throw new Error(`the page could not be read: ${asText(asFields(thrown)['text'])}`);
      return asFields(answer['result'])['value'];
    },
    close,
  };
}

/**
 * Persistent warm browser pool daemon: boots ONE browser session once, hands out strictly isolated
 * per-test BrowserContexts in milliseconds, wires virtual-time hooks, and rejects any state leak.
 */
export class ChromePoolDaemon {
  readonly #driver: BrowserPoolDriver;
  readonly #defaultViewport: ViewportSize;
  readonly #maxActive: number;
  readonly #defaultVirtualTime: VirtualTimeOptions | undefined;
  readonly #launchOptions: DriverLaunchOptions | undefined;

  #session: DriverSession | null = null;
  #bootPromise: Promise<DriverSession> | null = null;
  #closed = false;
  #coldBoots = 0;
  #coldBootMs = 0;
  #warmLeases = 0;
  #totalAcquireMs = 0;
  #disposedContexts = 0;
  #isolationViolations = 0;
  readonly #activeLeases = new Map<string, { readonly contextId: string; readonly context: IsolatedContextHandle }>();
  readonly #activeContextIds = new Set<string>();

  constructor(opts: ChromePoolOptions) {
    this.#driver = opts.driver;
    this.#defaultViewport = opts.defaultViewport ?? DEFAULT_VIEWPORT;
    this.#maxActive = opts.maxActiveContexts ?? 16;
    this.#defaultVirtualTime = opts.virtualTime;
    this.#launchOptions = opts.launchOptions;
  }

  /** Ensures the single warm persistent browser process is running (boots once, reuses forever until close). */
  async ensureWarm(): Promise<DriverSession> {
    if (this.#closed) throw new Error('chrome-pool: daemon is closed');
    if (this.#session !== null && (await this.#session.health())) {
      return this.#session;
    }
    if (this.#bootPromise !== null) return this.#bootPromise;
    const t0 = performance.now();
    this.#bootPromise = this.#driver
      .launch(this.#launchOptions)
      .then((session) => {
        this.#session = session;
        this.#coldBoots++;
        this.#coldBootMs = performance.now() - t0;
        this.#bootPromise = null;
        return session;
      })
      .catch((err: unknown) => {
        this.#bootPromise = null;
        throw err;
      });
    return this.#bootPromise;
  }

  /** Acquires a strictly isolated per-test BrowserContext from the warm daemon. */
  async acquire(opts: AcquireContextOptions = {}): Promise<ContextLease> {
    if (this.#closed) throw new Error('chrome-pool: daemon is closed');
    if (this.#activeLeases.size >= this.#maxActive) {
      throw new Error(`chrome-pool: max active contexts (${String(this.#maxActive)}) reached`);
    }
    const wasWarm = this.#session !== null;
    const t0 = performance.now();
    const session = await this.ensureWarm();
    const viewport = opts.viewport ?? this.#defaultViewport;
    const vtOpts = opts.virtualTime ?? this.#defaultVirtualTime;

    const context = await session.createContext({ viewport, virtualTime: vtOpts });
    try {
      await assertCleanContextIsolation(context, this.#activeContextIds);
    } catch (e) {
      this.#isolationViolations++;
      await Promise.allSettled([session.disposeContext(context.contextId)]);
      throw e;
    }

    let virtualTime: VirtualTimeState | null = null;
    if (vtOpts !== undefined) {
      virtualTime = await context.installVirtualTime(vtOpts);
    }

    const leaseId = `lease-${randomUUID().slice(0, 12)}`;
    const acquireMs = performance.now() - t0;
    this.#warmLeases++;
    this.#totalAcquireMs += acquireMs;
    this.#activeLeases.set(leaseId, { contextId: context.contextId, context });
    this.#activeContextIds.add(context.contextId);

    let released = false;
    return {
      leaseId,
      testId: opts.testId ?? null,
      driverKind: session.driverKind,
      context,
      acquiredAtMs: Date.now(),
      acquireMs,
      warmHit: wasWarm,
      virtualTime,
      release: async (): Promise<void> => {
        if (released) return;
        released = true;
        await this.release(leaseId);
      },
    };
  }

  /** Clears storage and disposes the leased BrowserContext so zero state can survive into another test. */
  async release(leaseId: string): Promise<void> {
    const entry = this.#activeLeases.get(leaseId);
    if (entry === undefined) return;
    try {
      if (this.#session !== null) await entry.context.clearStorage();
    } finally {
      await this.#drop(leaseId);
    }
  }

  /** Disposing a context throws away everything in it, and unlike clearing it asks nothing of a page that may be stuck or gone. */
  async #drop(leaseId: string): Promise<void> {
    const entry = this.#activeLeases.get(leaseId);
    if (entry === undefined) return;
    this.#activeLeases.delete(leaseId);
    this.#activeContextIds.delete(entry.contextId);
    if (this.#session === null) return;
    await this.#session.disposeContext(entry.contextId);
    this.#disposedContexts++;
  }

  /**
   * The warm browser for code that takes a ui-verify `Browser`: each page is a lease of its own, given back when the page closes.
   * Closing this view gives back its pages and leaves the pool running for the next one.
   */
  asBrowser(): PooledBrowser {
    const mine = new Set<string>();
    const giveBack = async (leaseId: string): Promise<void> => {
      mine.delete(leaseId);
      await this.#drop(leaseId);
    };
    const newCdpPage = async (viewport: ViewportSize): Promise<PooledPage> => {
      const { leaseId, context } = await this.acquire({ viewport });
      mine.add(leaseId);
      return pooledPage(context, () => giveBack(leaseId));
    };
    return {
      newPage: newCdpPage,
      newCdpPage,
      close: async () => {
        for (const leaseId of mine) await giveBack(leaseId);
      },
    };
  }

  /** Returns live pool telemetry and isolation audit counts. */
  health(): ChromePoolHealth {
    return {
      started: this.#session !== null,
      closed: this.#closed,
      driverKind: this.#driver.kind,
      pid: this.#session?.pid ?? null,
      coldBoots: this.#coldBoots,
      coldBootMs: this.#coldBootMs,
      warmLeases: this.#warmLeases,
      activeLeases: this.#activeLeases.size,
      disposedContexts: this.#disposedContexts,
      isolationViolations: this.#isolationViolations,
      averageAcquireMs: this.#warmLeases > 0 ? this.#totalAcquireMs / this.#warmLeases : 0,
    };
  }

  /** Disposes all active contexts and shuts down the persistent browser process. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const leaseIds = [...this.#activeLeases.keys()];
    for (const id of leaseIds) await Promise.allSettled([this.release(id)]);
    const session = this.#session;
    this.#session = null;
    if (session !== null) {
      await session.close();
    }
  }
}
