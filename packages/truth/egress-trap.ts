// Prod-mode network egress trap for tests and drills.
// Intercepts globalThis.fetch, http.request/get, https.request/get, and tls.connect,
// failing closed with UNMAPPED_REFUSED on any host outside loopback / the explicit allowlist.
import type * as HttpTypes from 'node:http';
import type * as HttpsTypes from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type * as TlsTypes from 'node:tls';

export const UNMAPPED_REFUSED = 'UNMAPPED_REFUSED' as const;
export const EGRESS_TRAP_SCHEMA = 'siso.truth.egress-trap/1' as const;

export type EgressChannel = 'fetch' | 'http.request' | 'http.get' | 'https.request' | 'https.get' | 'tls.connect';

export interface EgressEvent {
  readonly channel: EgressChannel;
  readonly host: string;
  readonly target: string;
  readonly allowed: boolean;
  readonly reason: string;
}

export interface EgressAllowPolicy {
  /** Allow loopback hosts (localhost, *.localhost, 127.0.0.0/8, ::1, ::ffff:127.0.0.0/8). Default true. */
  readonly allowLoopback?: boolean;
  /** Explicit allowlist of hostnames or wildcard suffixes (`*.example.test`, `.example.test`). */
  readonly allowHosts?: readonly string[];
  /** Allow local UNIX domain sockets when no remote host is specified. Default true. */
  readonly allowUnixSockets?: boolean;
  /** Allow `data:` and `blob:` in-memory URLs in fetch. Default false (fail-closed). */
  readonly allowDataUrls?: boolean;
}

export interface EgressTrapOptions extends EgressAllowPolicy {
  /** Optional observer invoked on every allowed or refused egress attempt. */
  readonly onEvent?: (event: EgressEvent) => void;
}

export interface EgressTrapSummary {
  readonly schema: typeof EGRESS_TRAP_SCHEMA;
  readonly active: boolean;
  readonly allowedCount: number;
  readonly refusedCount: number;
  readonly allowed: readonly EgressEvent[];
  readonly refused: readonly EgressEvent[];
}

export interface EgressTrapHandle {
  readonly active: boolean;
  readonly allowed: readonly EgressEvent[];
  readonly refused: readonly EgressEvent[];
  uninstall(): void;
  summary(): EgressTrapSummary;
}

export interface ExtractedTarget {
  readonly host: string;
  readonly target: string;
  readonly kind: 'network' | 'unix-socket' | 'data-url' | 'invalid';
  readonly reason: string;
}

export class EgressRefusedError extends Error {
  readonly code: typeof UNMAPPED_REFUSED;
  readonly channel: EgressChannel;
  readonly host: string;
  readonly target: string;
  readonly reason: string;

  constructor(channel: EgressChannel, host: string, target: string, reason: string) {
    super(`${UNMAPPED_REFUSED}: blocked ${channel} to "${target || host || '<unknown>'}" (${reason})`);
    this.name = 'EgressRefusedError';
    this.code = UNMAPPED_REFUSED;
    this.channel = channel;
    this.host = host;
    this.target = target;
    this.reason = reason;
  }
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV4_MAPPED_127_RE = /^::ffff:127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV4_MAPPED_HEX_127_RE = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/;

/** Normalize a hostname: trim, lowercase, strip IPv6 brackets and trailing DNS root dot. */
export function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return '';
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  return unwrapped.endsWith('.') ? unwrapped.slice(0, -1) : unwrapped;
}

/** Split `host:port` (including bracketed IPv6 `[::1]:8080`) into the normalized hostname. */
function stripPort(hostHeader: string): string {
  const trimmed = hostHeader.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close > 0) return normalizeHost(trimmed.slice(0, close + 1));
    return '';
  }
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  // Bare IPv6 address has multiple colons; host:port has exactly one.
  if (firstColon !== -1 && firstColon === lastColon) return normalizeHost(trimmed.slice(0, firstColon));
  return normalizeHost(trimmed);
}

function validOctets(match: RegExpExecArray): boolean {
  for (let i = 1; i <= 4; i++) {
    const n = Number(match[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

/** True iff `rawHost` is strictly a loopback address (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`). */
export function isLoopbackHost(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (host === '') return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (IPV4_MAPPED_HEX_127_RE.test(host)) return true;
  const mapped = IPV4_MAPPED_127_RE.exec(host);
  if (mapped !== null) {
    const a = Number(mapped[1]), b = Number(mapped[2]), c = Number(mapped[3]);
    return a >= 0 && a <= 255 && b >= 0 && b <= 255 && c >= 0 && c <= 255;
  }
  const v4 = IPV4_RE.exec(host);
  if (v4 !== null && validOctets(v4)) return Number(v4[1]) === 127;
  return false;
}

function matchesAllowEntry(host: string, rawEntry: string): boolean {
  const entry = normalizeHost(rawEntry);
  if (entry === '') return false;
  if (entry.startsWith('*.')) {
    const suffix = entry.slice(1); // `.example.test`
    return host.length > suffix.length && host.endsWith(suffix);
  }
  if (entry.startsWith('.')) {
    return host.length > entry.length && host.endsWith(entry);
  }
  return host === entry;
}

/** Evaluate whether a normalized host is permitted by the egress allow policy (fail-closed). */
export function isHostAllowed(rawHost: string, policy: EgressAllowPolicy = {}): boolean {
  const host = normalizeHost(rawHost);
  if (host === '') return false;
  if ((policy.allowLoopback ?? true) && isLoopbackHost(host)) return true;
  const list = policy.allowHosts ?? [];
  return list.some((entry) => matchesAllowEntry(host, entry));
}

function evaluateTarget(extracted: ExtractedTarget, policy: EgressAllowPolicy): { readonly allowed: boolean; readonly reason: string } {
  if (extracted.kind === 'invalid') return { allowed: false, reason: extracted.reason };
  if (extracted.kind === 'unix-socket') {
    const ok = policy.allowUnixSockets ?? true;
    return ok ? { allowed: true, reason: 'unix-socket-allowed' } : { allowed: false, reason: 'unix-socket-refused' };
  }
  if (extracted.kind === 'data-url') {
    const ok = policy.allowDataUrls ?? false;
    return ok ? { allowed: true, reason: 'data-url-allowed' } : { allowed: false, reason: 'data-url-refused' };
  }
  if (isHostAllowed(extracted.host, policy)) {
    return { allowed: true, reason: isLoopbackHost(extracted.host) ? 'loopback-allowed' : 'allowlist-match' };
  }
  return { allowed: false, reason: 'host-not-in-allowlist' };
}

function isRecordObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Extract target host metadata from a `fetch(input, init)` input argument. */
export function extractFetchTarget(input: unknown): ExtractedTarget {
  let rawUrl = '';
  if (typeof input === 'string') rawUrl = input;
  else if (input instanceof URL) rawUrl = input.href;
  else if (isRecordObj(input) && typeof input['url'] === 'string') rawUrl = input['url'];
  else {
    const label = typeof input === 'number' || typeof input === 'boolean' ? String(input) : '<invalid-fetch-input>';
    return { host: '', target: label, kind: 'invalid', reason: 'unparseable-fetch-input' };
  }

  const trimmed = rawUrl.trim();
  if (trimmed === '') return { host: '', target: '', kind: 'invalid', reason: 'empty-url' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { host: '', target: trimmed, kind: 'invalid', reason: 'invalid-or-relative-url' };
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
    return { host: '', target: `${parsed.protocol}//`, kind: 'data-url', reason: `${parsed.protocol} url` };
  }
  const host = normalizeHost(parsed.hostname);
  if (host === '') return { host: '', target: parsed.href, kind: 'invalid', reason: 'missing-hostname' };
  return { host, target: parsed.host || host, kind: 'network', reason: 'url' };
}

/** Extract target host metadata from `http.request` / `https.request` / `http.get` / `https.get` arguments. */
export function extractHttpTarget(args: readonly unknown[]): ExtractedTarget {
  const first = args[0];
  const second = args[1];
  if (typeof first === 'string' || first instanceof URL) {
    const fromUrl = extractFetchTarget(first);
    if (fromUrl.kind === 'network') return fromUrl;
    if (isRecordObj(second) && typeof second['socketPath'] === 'string' && second['socketPath'].trim() !== '') {
      return { host: '', target: second['socketPath'], kind: 'unix-socket', reason: 'socketPath' };
    }
    return fromUrl;
  }
  if (isRecordObj(first)) {
    const socketPath = typeof first['socketPath'] === 'string' ? first['socketPath'].trim() : '';
    const rawHost = typeof first['hostname'] === 'string' && first['hostname'].trim() !== ''
      ? first['hostname']
      : typeof first['host'] === 'string' && first['host'].trim() !== ''
        ? first['host']
        : '';
    if (rawHost === '' && socketPath !== '') {
      return { host: '', target: socketPath, kind: 'unix-socket', reason: 'socketPath' };
    }
    // Node defaults http.request({ port }) with neither host nor hostname to localhost.
    if (rawHost === '' && (typeof first['port'] === 'number' || typeof first['port'] === 'string')) {
      return { host: 'localhost', target: `localhost:${String(first['port'])}`, kind: 'network', reason: 'default-localhost' };
    }
    if (rawHost === '') {
      return { host: '', target: '', kind: 'invalid', reason: 'missing-host-in-options' };
    }
    const host = stripPort(rawHost);
    if (host === '') return { host: '', target: rawHost, kind: 'invalid', reason: 'invalid-host' };
    const portVal = first['port'];
    const portSuffix = (typeof portVal === 'number' || typeof portVal === 'string') && !rawHost.includes(':') ? `:${portVal}` : '';
    return { host, target: `${rawHost}${portSuffix}`, kind: 'network', reason: 'options' };
  }
  return { host: '', target: '', kind: 'invalid', reason: 'missing-request-target' };
}

/** Extract target host metadata from `tls.connect` arguments across all Node overloads. */
export function extractTlsTarget(args: readonly unknown[]): ExtractedTarget {
  const first = args[0];
  if (typeof first === 'string') {
    const trimmed = first.trim();
    return trimmed === ''
      ? { host: '', target: '', kind: 'invalid', reason: 'empty-tls-path' }
      : { host: '', target: trimmed, kind: 'unix-socket', reason: 'tls-unix-path' };
  }
  if (typeof first === 'number') {
    const second = args[1];
    const third = args[2];
    let rawHost = '';
    if (typeof second === 'string' && second.trim() !== '') rawHost = second;
    else if (isRecordObj(second)) {
      rawHost = typeof second['host'] === 'string' ? second['host'] : typeof second['servername'] === 'string' ? second['servername'] : '';
    } else if (isRecordObj(third)) {
      rawHost = typeof third['host'] === 'string' ? third['host'] : typeof third['servername'] === 'string' ? third['servername'] : '';
    }
    const host = rawHost === '' ? 'localhost' : stripPort(rawHost);
    return host === ''
      ? { host: '', target: `${rawHost}:${first}`, kind: 'invalid', reason: 'invalid-tls-host' }
      : { host, target: `${host}:${first}`, kind: 'network', reason: 'tls-port-host' };
  }
  if (isRecordObj(first)) {
    const path = typeof first['path'] === 'string' ? first['path'].trim() : '';
    const rawHost = typeof first['host'] === 'string' && first['host'].trim() !== ''
      ? first['host']
      : typeof first['servername'] === 'string' && first['servername'].trim() !== ''
        ? first['servername']
        : '';
    if (rawHost === '' && path !== '') {
      return { host: '', target: path, kind: 'unix-socket', reason: 'tls-options-path' };
    }
    if (rawHost === '' && (typeof first['port'] === 'number' || typeof first['port'] === 'string')) {
      return { host: 'localhost', target: `localhost:${String(first['port'])}`, kind: 'network', reason: 'tls-default-localhost' };
    }
    if (rawHost === '') {
      return { host: '', target: '', kind: 'invalid', reason: 'missing-tls-host' };
    }
    const host = stripPort(rawHost);
    if (host === '') return { host: '', target: rawHost, kind: 'invalid', reason: 'invalid-tls-host' };
    const portVal = first['port'];
    const portSuffix = typeof portVal === 'number' || typeof portVal === 'string' ? `:${portVal}` : '';
    return { host, target: `${host}${portSuffix}`, kind: 'network', reason: 'tls-options' };
  }
  return { host: '', target: '', kind: 'invalid', reason: 'missing-tls-target' };
}

interface MutableHttpMod {
  request: typeof HttpTypes.request;
  get: typeof HttpTypes.get;
}
interface MutableHttpsMod {
  request: typeof HttpsTypes.request;
  get: typeof HttpsTypes.get;
}
interface MutableTlsMod {
  connect: typeof TlsTypes.connect;
}

/**
 * Install a fail-closed egress trap across `globalThis.fetch`, `http.request`/`get`,
 * `https.request`/`get`, and `tls.connect` (including live ESM named imports via `syncBuiltinESMExports`).
 */
export function installEgressTrap(options: EgressTrapOptions = {}): EgressTrapHandle {
  const nodeRequire = createRequire(import.meta.url); // not as this file loads: a warm process ends with the program that asks for it
  const httpMod = nodeRequire('node:http') as MutableHttpMod;
  const httpsMod = nodeRequire('node:https') as MutableHttpsMod;
  const tlsMod = nodeRequire('node:tls') as MutableTlsMod;

  const origFetchVal: unknown = Reflect.get(globalThis, 'fetch');
  const origFetch = typeof origFetchVal === 'function' ? (origFetchVal as typeof globalThis.fetch) : undefined;
  const origHttpRequest = httpMod.request;
  const origHttpGet = httpMod.get;
  const origHttpsRequest = httpsMod.request;
  const origHttpsGet = httpsMod.get;
  const origTlsConnect = tlsMod.connect;

  const allowed: EgressEvent[] = [];
  const refused: EgressEvent[] = [];
  let isActive = true;

  const check = (channel: EgressChannel, extracted: ExtractedTarget): EgressRefusedError | null => {
    const verdict = evaluateTarget(extracted, options);
    const event: EgressEvent = {
      channel,
      host: extracted.host,
      target: extracted.target,
      allowed: verdict.allowed,
      reason: verdict.reason,
    };
    if (verdict.allowed) {
      allowed.push(event);
      options.onEvent?.(event);
      return null;
    }
    refused.push(event);
    options.onEvent?.(event);
    return new EgressRefusedError(channel, extracted.host, extracted.target, verdict.reason);
  };

  const trappedFetch: typeof globalThis.fetch = (input, init) => {
    const refusal = check('fetch', extractFetchTarget(input));
    if (refusal !== null) return Promise.reject(refusal);
    if (origFetch === undefined) {
      const targetLabel = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return Promise.reject(new EgressRefusedError('fetch', '', targetLabel, 'fetch-unavailable'));
    }
    return origFetch.call(globalThis, input, init);
  };

  const wrapHttp = (
    channel: 'http.request' | 'http.get' | 'https.request' | 'https.get',
    targetMod: MutableHttpMod | MutableHttpsMod,
    origFn: (...args: never[]) => unknown,
  ): ((...callArgs: unknown[]) => unknown) => function trappedHttp(...callArgs: unknown[]): unknown {
    const refusal = check(channel, extractHttpTarget(callArgs));
    if (refusal !== null) throw refusal;
    return Reflect.apply(origFn, targetMod, callArgs);
  };

  const trappedTlsConnect = function trappedTls(...callArgs: unknown[]): unknown {
    const refusal = check('tls.connect', extractTlsTarget(callArgs));
    if (refusal !== null) throw refusal;
    return Reflect.apply(origTlsConnect, tlsMod, callArgs);
  };

  Reflect.set(globalThis, 'fetch', trappedFetch);
  Reflect.set(httpMod, 'request', wrapHttp('http.request', httpMod, origHttpRequest));
  Reflect.set(httpMod, 'get', wrapHttp('http.get', httpMod, origHttpGet));
  Reflect.set(httpsMod, 'request', wrapHttp('https.request', httpsMod, origHttpsRequest));
  Reflect.set(httpsMod, 'get', wrapHttp('https.get', httpsMod, origHttpsGet));
  Reflect.set(tlsMod, 'connect', trappedTlsConnect);
  syncBuiltinESMExports();

  const uninstall = (): void => {
    if (!isActive) return;
    isActive = false;
    if (origFetch !== undefined) Reflect.set(globalThis, 'fetch', origFetch);
    httpMod.request = origHttpRequest;
    httpMod.get = origHttpGet;
    httpsMod.request = origHttpsRequest;
    httpsMod.get = origHttpsGet;
    tlsMod.connect = origTlsConnect;
    syncBuiltinESMExports();
  };

  return {
    get active(): boolean { return isActive; },
    get allowed(): readonly EgressEvent[] { return allowed; },
    get refused(): readonly EgressEvent[] { return refused; },
    uninstall,
    summary: (): EgressTrapSummary => ({
      schema: EGRESS_TRAP_SCHEMA,
      active: isActive,
      allowedCount: allowed.length,
      refusedCount: refused.length,
      allowed: [...allowed],
      refused: [...refused],
    }),
  };
}

/** Run `fn` under an active egress trap, always restoring original network bindings in `finally`. */
export async function withEgressTrap<T>(
  options: EgressTrapOptions,
  fn: (trap: EgressTrapHandle) => Promise<T> | T,
): Promise<T> {
  const trap = installEgressTrap(options);
  try {
    return await fn(trap);
  } finally {
    trap.uninstall();
  }
}
