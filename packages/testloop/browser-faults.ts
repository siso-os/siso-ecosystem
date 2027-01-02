// browser-faults: generic, zero-dependency real-browser fault-injection primitives.
// Provides a deterministic fault state machine, CDP JSON-RPC payload builders, device-revoked
// init script generator, and structural CdpFaultPage applier for Chromium/CDP harnesses.
export const BROWSER_FAULTS_SCHEMA = 'siso.browser-faults/1';

export type CutNetworkMode = 'drop' | 'abort' | 'stall';
export type RevokableDevice = 'camera' | 'microphone' | 'geolocation' | 'notifications';
export type DeviceRevokedReason = 'NotAllowedError' | 'NotFoundError' | 'NotReadableError';

export type CdpFaultFields = Readonly<Record<string, unknown>>;

/** Structural subset of a CDP page session (satisfied by `packages/ui-verify/chrome.ts` `CdpPage`). */
export interface CdpFaultPage {
  send(method: string, params?: CdpFaultFields): Promise<CdpFaultFields>;
  say(method: string, params?: CdpFaultFields): void;
  on(event: string, fn: (params: CdpFaultFields) => void): () => void;
}

export interface CutNetworkFault {
  readonly kind: 'cut-network';
  readonly mode?: CutNetworkMode;
  readonly durationMs?: number;
  readonly urlPattern?: string;
}

export interface Busy503Fault {
  readonly kind: 'busy-503';
  readonly retryAfterSeconds?: number;
  readonly body?: string;
  readonly contentType?: string;
  readonly durationMs?: number;
  readonly urlPattern?: string;
}

export interface SlowLinkFault {
  readonly kind: 'slow-link';
  readonly latencyMs: number;
  readonly jitterMs?: number;
  readonly seed?: number;
  readonly downloadKbps?: number;
  readonly uploadKbps?: number;
  readonly durationMs?: number;
  readonly urlPattern?: string;
}

export interface DeviceRevokedFault {
  readonly kind: 'device-revoked';
  readonly devices: readonly RevokableDevice[];
  readonly reason?: DeviceRevokedReason;
  readonly origin?: string;
  readonly durationMs?: number;
}

export type BrowserFault = CutNetworkFault | Busy503Fault | SlowLinkFault | DeviceRevokedFault;

export interface CdpCommand {
  readonly method: string;
  readonly params: CdpFaultFields;
}

export interface FaultEvent {
  readonly atMs: number;
  readonly type: 'inject' | 'restore' | 'intercept';
  readonly faultKind: BrowserFault['kind'] | null;
  readonly detail: string;
}

export interface FaultEvidence {
  readonly schema: typeof BROWSER_FAULTS_SCHEMA;
  readonly active: BrowserFault | null;
  readonly injectedCount: number;
  readonly restoredCount: number;
  readonly interceptedCount: number;
  readonly events: readonly FaultEvent[];
}

export interface BrowserFaultController {
  inject(fault: BrowserFault): { readonly fault: BrowserFault; readonly atMs: number; readonly expiresAtMs: number | null };
  restore(): { readonly previous: BrowserFault | null; readonly atMs: number };
  active(): BrowserFault | null;
  matchRequest(url: string): BrowserFault | null;
  nextDelayMs(): number;
  recordIntercept(url: string, action: string): void;
  evidence(): FaultEvidence;
}

const CDP_PERMISSION_NAME: Readonly<Record<RevokableDevice, string>> = {
  camera: 'videoCapture',
  microphone: 'audioCapture',
  geolocation: 'geolocation',
  notifications: 'notifications',
};

function wildcardMatch(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starPi = -1;
  let starTi = 0;
  while (ti < text.length) {
    const pc = pattern[pi];
    if (pc === '?' || pc === text[ti]) {
      ti += 1;
      pi += 1;
    } else if (pc === '*') {
      starPi = pi;
      starTi = ti;
      pi += 1;
    } else if (starPi >= 0) {
      pi = starPi + 1;
      starTi += 1;
      ti = starTi;
    } else {
      return false;
    }
  }
  while (pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

/** Deterministic URL matcher supporting exact substring or CDP-style `*`/`?` wildcards without dynamic regexes. */
export function faultMatchesUrl(url: string, pattern: string | undefined): boolean {
  if (pattern === undefined || pattern === '' || pattern === '*') return true;
  if (pattern.includes('*') || pattern.includes('?')) {
    if (wildcardMatch(url, pattern)) return true;
    try {
      const parsed = new URL(url, 'http://127.0.0.1');
      return wildcardMatch(parsed.pathname, pattern) || wildcardMatch(`${parsed.pathname}${parsed.search}`, pattern);
    } catch {
      return false;
    }
  }
  return url.includes(pattern);
}

function validateFault(fault: BrowserFault): void {
  if (fault.durationMs !== undefined && (!Number.isFinite(fault.durationMs) || fault.durationMs < 0)) {
    throw new RangeError('browser-faults: durationMs must be a non-negative finite number');
  }
  switch (fault.kind) {
    case 'cut-network': {
      const mode = fault.mode ?? 'drop';
      if (mode !== 'drop' && mode !== 'abort' && mode !== 'stall') {
        throw new TypeError(`browser-faults: invalid cut-network mode "${String(mode)}"`);
      }
      return;
    }
    case 'busy-503': {
      const retry = fault.retryAfterSeconds ?? 5;
      if (!Number.isFinite(retry) || retry < 0) throw new RangeError('browser-faults: retryAfterSeconds must be >= 0');
      return;
    }
    case 'slow-link': {
      if (!Number.isFinite(fault.latencyMs) || fault.latencyMs < 0) {
        throw new RangeError('browser-faults: latencyMs must be >= 0');
      }
      if (fault.jitterMs !== undefined && (!Number.isFinite(fault.jitterMs) || fault.jitterMs < 0)) {
        throw new RangeError('browser-faults: jitterMs must be >= 0');
      }
      return;
    }
    case 'device-revoked': {
      if (fault.devices.length === 0) throw new RangeError('browser-faults: device-revoked requires at least one device');
      return;
    }
    default: {
      const neverFault: never = fault;
      throw new TypeError(`browser-faults: unknown fault ${JSON.stringify(neverFault)}`);
    }
  }
}

/** Deterministic 32-bit xorshift PRNG for reproducible jitter without ambient randomness. */
function nextXorshift32(state: number): number {
  let x = state | 0;
  if (x === 0) x = 0x6d2b79f5;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

/** Create a deterministic browser fault state machine with an injectable clock. */
export function createFaultController(now: () => number = () => performance.now()): BrowserFaultController {
  let current: BrowserFault | null = null;
  let expiresAtMs: number | null = null;
  let prngState = 1;
  let injectedCount = 0;
  let restoredCount = 0;
  let interceptedCount = 0;
  const events: FaultEvent[] = [];

  const maybeExpire = (): BrowserFault | null => {
    if (current !== null && expiresAtMs !== null && now() >= expiresAtMs) {
      const expired = current;
      current = null;
      expiresAtMs = null;
      restoredCount += 1;
      events.push({ atMs: now(), type: 'restore', faultKind: expired.kind, detail: 'duration-elapsed' });
    }
    return current;
  };

  return {
    inject(fault: BrowserFault) {
      validateFault(fault);
      const atMs = now();
      current = fault;
      expiresAtMs = fault.durationMs !== undefined && fault.durationMs > 0 ? atMs + fault.durationMs : null;
      if (fault.kind === 'slow-link') prngState = (fault.seed ?? 1) >>> 0;
      injectedCount += 1;
      events.push({ atMs, type: 'inject', faultKind: fault.kind, detail: fault.kind });
      return { fault, atMs, expiresAtMs };
    },
    restore() {
      const atMs = now();
      const previous = current;
      current = null;
      expiresAtMs = null;
      if (previous !== null) {
        restoredCount += 1;
        events.push({ atMs, type: 'restore', faultKind: previous.kind, detail: 'manual-restore' });
      }
      return { previous, atMs };
    },
    active: () => maybeExpire(),
    matchRequest(url: string) {
      const active = maybeExpire();
      if (active === null || active.kind === 'device-revoked') return null;
      return faultMatchesUrl(url, active.urlPattern) ? active : null;
    },
    nextDelayMs() {
      const active = maybeExpire();
      if (active === null || active.kind !== 'slow-link') return 0;
      const jitter = active.jitterMs ?? 0;
      if (jitter <= 0) return Math.round(active.latencyMs);
      prngState = nextXorshift32(prngState);
      return Math.round(active.latencyMs + (prngState % (Math.floor(jitter) + 1)));
    },
    recordIntercept(url: string, action: string) {
      const active = maybeExpire();
      interceptedCount += 1;
      events.push({ atMs: now(), type: 'intercept', faultKind: active?.kind ?? null, detail: `${action} ${url}` });
    },
    evidence() {
      return {
        schema: BROWSER_FAULTS_SCHEMA,
        active: maybeExpire(),
        injectedCount,
        restoredCount,
        interceptedCount,
        events: [...events],
      };
    },
  };
}

/** Build the default HTTP 503 response fields for a `busy-503` fault. */
export function resolveBusy503Response(fault: Busy503Fault): {
  readonly statusCode: 503;
  readonly retryAfterSeconds: number;
  readonly contentType: string;
  readonly body: string;
} {
  const retryAfterSeconds = Math.max(0, Math.round(fault.retryAfterSeconds ?? 5));
  const contentType = fault.contentType ?? 'application/json; charset=utf-8';
  const body = fault.body ?? JSON.stringify({ error: 'service_unavailable', retryAfterSeconds });
  return { statusCode: 503, retryAfterSeconds, contentType, body };
}

/** Build CDP JSON-RPC commands to activate a fault in Chromium without external libraries. */
export function buildCdpFaultCommands(fault: BrowserFault): readonly CdpCommand[] {
  validateFault(fault);
  switch (fault.kind) {
    case 'cut-network': {
      if (fault.urlPattern !== undefined && fault.urlPattern !== '' && fault.urlPattern !== '*') {
        return [{ method: 'Fetch.enable', params: { patterns: [{ urlPattern: fault.urlPattern, requestStage: 'Request' }] } }];
      }
      return [
        { method: 'Network.enable', params: {} },
        { method: 'Network.emulateNetworkConditions', params: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 } },
      ];
    }
    case 'busy-503':
      return [{ method: 'Fetch.enable', params: { patterns: [{ urlPattern: fault.urlPattern ?? '*', requestStage: 'Request' }] } }];
    case 'slow-link': {
      const toBps = (kbps: number | undefined): number => (kbps === undefined ? -1 : Math.max(0, Math.round((kbps * 1000) / 8)));
      return [
        { method: 'Network.enable', params: {} },
        {
          method: 'Network.emulateNetworkConditions',
          params: {
            offline: false,
            latency: fault.latencyMs,
            downloadThroughput: toBps(fault.downloadKbps),
            uploadThroughput: toBps(fault.uploadKbps),
          },
        },
      ];
    }
    case 'device-revoked':
      return fault.devices.map((device) => ({
        method: 'Browser.setPermission',
        params: {
          permission: { name: CDP_PERMISSION_NAME[device] },
          setting: 'denied',
          ...(fault.origin !== undefined ? { origin: fault.origin } : {}),
        },
      }));
    default: {
      const neverFault: never = fault;
      throw new TypeError(`browser-faults: unknown fault ${JSON.stringify(neverFault)}`);
    }
  }
}

/** Build the CDP `Fetch.fulfillRequest` command for a paused request under `busy-503`. */
export function buildCdpFulfill503(requestId: string, fault: Busy503Fault): CdpCommand {
  const res = resolveBusy503Response(fault);
  return {
    method: 'Fetch.fulfillRequest',
    params: {
      requestId,
      responseCode: res.statusCode,
      responseHeaders: [
        { name: 'content-type', value: res.contentType },
        { name: 'retry-after', value: String(res.retryAfterSeconds) },
      ],
      body: Buffer.from(res.body, 'utf8').toString('base64'),
    },
  };
}

/** Build the CDP `Fetch.failRequest` command for a paused request under `cut-network`. */
export function buildCdpFailRequest(requestId: string, errorReason = 'InternetDisconnected'): CdpCommand {
  return { method: 'Fetch.failRequest', params: { requestId, errorReason } };
}

/** Build CDP JSON-RPC commands to cleanly restore browser state after a fault. */
export function buildCdpRestoreCommands(previous: BrowserFault): readonly CdpCommand[] {
  switch (previous.kind) {
    case 'cut-network':
      if (previous.urlPattern !== undefined && previous.urlPattern !== '' && previous.urlPattern !== '*') {
        return [{ method: 'Fetch.disable', params: {} }];
      }
      return [{ method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } }];
    case 'busy-503':
      return [{ method: 'Fetch.disable', params: {} }];
    case 'slow-link':
      return [{ method: 'Network.emulateNetworkConditions', params: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } }];
    case 'device-revoked':
      return [{ method: 'Browser.resetPermissions', params: {} }];
    default: {
      const neverFault: never = previous;
      throw new TypeError(`browser-faults: unknown fault ${JSON.stringify(neverFault)}`);
    }
  }
}

/** Build a zero-dependency page init script that revokes media devices and dispatches `ended` + `devicechange`. */
export function buildDeviceRevokedInitScript(fault: DeviceRevokedFault): string {
  validateFault(fault);
  const deniedAudio = fault.devices.includes('microphone');
  const deniedVideo = fault.devices.includes('camera');
  const reason = fault.reason ?? 'NotAllowedError';
  const deniedPermissions = JSON.stringify(fault.devices);
  return `(() => {
  const denied = new Set(${deniedPermissions});
  const reason = ${JSON.stringify(reason)};
  const state = { audio: ${String(deniedAudio)}, video: ${String(deniedVideo)}, tracks: { audio: new Set(), video: new Set() } };
  const md = navigator.mediaDevices;
  if (md) {
    const origGet = md.getUserMedia.bind(md);
    const origEnum = md.enumerateDevices.bind(md);
    md.getUserMedia = async (constraints) => {
      if (constraints && constraints.audio && state.audio) throw new DOMException('microphone revoked', reason);
      if (constraints && constraints.video && state.video) throw new DOMException('camera revoked', reason);
      const stream = await origGet(constraints);
      for (const track of stream.getTracks()) {
        if (track.kind === 'audio' || track.kind === 'video') state.tracks[track.kind].add(track);
      }
      return stream;
    };
    md.enumerateDevices = async () => {
      const list = await origEnum();
      return list.filter((d) => !(state.audio && d.kind.startsWith('audio')) && !(state.video && d.kind.startsWith('video')));
    };
    for (const kind of ['audio', 'video']) {
      if (!state[kind]) continue;
      for (const track of state.tracks[kind]) {
        try { track.stop(); } catch { /* ignore */ }
        try { track.dispatchEvent(new Event('ended')); } catch { /* ignore */ }
      }
    }
    try { md.dispatchEvent(new Event('devicechange')); } catch { /* ignore */ }
  }
  const perms = navigator.permissions;
  if (perms && typeof perms.query === 'function') {
    const origQuery = perms.query.bind(perms);
    perms.query = async (desc) => {
      if (desc && typeof desc.name === 'string' && denied.has(desc.name)) {
        return { state: 'denied', name: desc.name, onchange: null, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } };
      }
      return origQuery(desc);
    };
  }
  globalThis.__sisoBrowserFaults = {
    restoreDevices() {
      state.audio = false;
      state.video = false;
      denied.clear();
      if (md) { try { md.dispatchEvent(new Event('devicechange')); } catch { /* ignore */ } }
    },
  };
})();`;
}

/** Apply a fault directly to a `CdpFaultPage` and return an async restore callback. */
export async function applyFaultToCdpPage(
  page: CdpFaultPage,
  fault: BrowserFault,
  controller: BrowserFaultController = createFaultController(),
): Promise<() => Promise<void>> {
  controller.inject(fault);
  let unsub: (() => void) | null = null;
  let restored = false;

  const needsFetchIntercept = fault.kind === 'busy-503'
    || (fault.kind === 'cut-network' && fault.urlPattern !== undefined && fault.urlPattern !== '' && fault.urlPattern !== '*');

  if (needsFetchIntercept) {
    unsub = page.on('Fetch.requestPaused', (params) => {
      const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
      const reqObj = params['request'];
      const url = typeof reqObj === 'object' && reqObj !== null && typeof (reqObj as CdpFaultFields)['url'] === 'string'
        ? String((reqObj as CdpFaultFields)['url'])
        : '';
      if (requestId === '') return;
      if (fault.kind === 'busy-503') {
        controller.recordIntercept(url, 'cdp-busy-503');
        const cmd = buildCdpFulfill503(requestId, fault);
        page.say(cmd.method, cmd.params);
      } else {
        controller.recordIntercept(url, 'cdp-cut-network');
        const cmd = buildCdpFailRequest(requestId);
        page.say(cmd.method, cmd.params);
      }
    });
  }

  for (const cmd of buildCdpFaultCommands(fault)) {
    await page.send(cmd.method, cmd.params);
  }
  if (fault.kind === 'device-revoked') {
    const script = buildDeviceRevokedInitScript(fault);
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
    await page.send('Runtime.evaluate', { expression: script });
  }

  return async () => {
    if (restored) return;
    restored = true;
    unsub?.();
    controller.restore();
    for (const cmd of buildCdpRestoreCommands(fault)) {
      await page.send(cmd.method, cmd.params);
    }
    if (fault.kind === 'device-revoked') {
      await page.send('Runtime.evaluate', { expression: 'globalThis.__sisoBrowserFaults?.restoreDevices?.()' });
    }
  };
}
