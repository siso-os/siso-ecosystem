// Preloaded egress trap (`node --import packages/deploy/egress-trap.ts`).
//
// Policy:
//   - Loopback destinations (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.1`, `localhost`) pass straight through.
//   - Mapped production hostnames (from `SISO_EGRESS_MAP`) rewrite to a loopback fake and stamp `x-siso-original-host`.
//   - Any unmapped `fetch`, `http`, `https`, or `tls` attempt appends an `UNMAPPED_REFUSED` JSONL line to `SISO_EGRESS_LOG`
//     (when set) and throws synchronously / rejects before any packet leaves the process.
//
// Zero external dependencies: only Node built-ins. Self-contained so `node --import` works from any checkout.
import { appendFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import tls from 'node:tls';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

const ORIGINAL_HOST_HEADER = 'x-siso-original-host';
const UNMAPPED_REFUSED = 'UNMAPPED_REFUSED';
const MAPPED_REDIRECT = 'MAPPED_REDIRECT';

const INSTALLED = Symbol.for('siso.egress-trap.installed');
const BANNED_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type LooseRecord = Record<string, unknown>;
type HttpCallback = ((res: http.IncomingMessage) => void) | undefined;
type TlsCallback = (() => void) | undefined;
type FetchFn = typeof globalThis.fetch;

/** True only for strict loopback hostnames / IP literals. Ambiguous encodings return false (fail closed). */
function isLoopbackHost(rawHost: unknown): boolean {
  if (typeof rawHost !== 'string' || rawHost.length === 0) return false;
  const trimmed = rawHost.trim().toLowerCase();
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const host = unwrapped.endsWith('.') ? unwrapped.slice(0, -1) : unwrapped;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.startsWith('::ffff:')) return isLoopbackIpv4(host.slice('::ffff:'.length));
  return isLoopbackIpv4(host);
}

function isLoopbackIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  return nums[0] === 127;
}

/** Parse a `SISO_EGRESS_MAP` JSON string into a Map of lowercase host/host:port -> URL (loopback targets only). */
function parseEgressMap(raw: string | undefined): Map<string, URL> {
  const out = new Map<string, URL>();
  if (typeof raw !== 'string' || raw.trim() === '') return out;
  const parsed = parseJson(raw);
  if (!isRecord(parsed)) {
    throw new Error('egress-trap: SISO_EGRESS_MAP must be a JSON object');
  }
  for (const key of Object.keys(parsed)) {
    if (BANNED_MAP_KEYS.has(key)) throw new Error(`egress-trap: forbidden SISO_EGRESS_MAP key "${key}"`);
    const targetRaw = parsed[key];
    if (typeof targetRaw !== 'string' || targetRaw.trim() === '') {
      throw new Error(`egress-trap: mapping for "${key}" must be a non-empty string`);
    }
    const normalized = targetRaw.includes('://') ? targetRaw : `http://${targetRaw}`;
    const targetUrl = new URL(normalized);
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'tls:') {
      throw new Error(`egress-trap: unsupported target protocol "${targetUrl.protocol}" for "${key}"`);
    }
    if (!isLoopbackHost(targetUrl.hostname)) {
      throw new Error(`egress-trap: target for "${key}" must be loopback, got "${targetUrl.hostname}"`);
    }
    out.set(key.trim().toLowerCase().replace(/\.$/, ''), targetUrl);
  }
  return out;
}

function appendLog(logPath: string | undefined, entry: LooseRecord): void {
  if (typeof logPath !== 'string' || logPath.trim() === '') return;
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

function refusedError(transport: string, host: string, port: number): Error & { code?: string } {
  const err: Error & { code?: string } = new Error(`${UNMAPPED_REFUSED}: ${transport} egress to ${host}:${port} blocked by egress trap`);
  err.code = UNMAPPED_REFUSED;
  return err;
}

function lookupTarget(egressMap: ReadonlyMap<string, URL>, host: string, port: number): URL | undefined {
  const normHost = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return egressMap.get(`${normHost}:${port}`) ?? egressMap.get(normHost);
}

const defaultPortForProtocol = (protocol: string): number => (protocol === 'https:' || protocol === 'tls:' ? 443 : 80);

function formatHostHeader(host: string, port: number, protocol: string): string {
  const normHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const def = defaultPortForProtocol(protocol);
  return port === def ? normHost : `${normHost}:${port}`;
}

function nonEmpty(value: unknown): string | number | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (typeof value === 'number') return value;
  return undefined;
}

function parseHostAndPort(raw: string): { hostname: string; port: string | undefined } {
  const s = raw.trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end !== -1) {
      const host = s.slice(1, end);
      const rest = s.slice(end + 1);
      return rest.startsWith(':') ? { hostname: host, port: rest.slice(1) } : { hostname: host, port: undefined };
    }
  }
  const idx = s.lastIndexOf(':');
  if (idx !== -1 && s.indexOf(':') === idx) return { hostname: s.slice(0, idx), port: s.slice(idx + 1) };
  return { hostname: s, port: undefined };
}

interface NormalizedHttpArgs {
  readonly url: URL | null;
  readonly options: LooseRecord;
  readonly callback: HttpCallback;
  readonly protocol: string;
  readonly hostname: string;
  readonly port: number;
}

function asHttpCallback(v: unknown): HttpCallback {
  return typeof v === 'function' ? (v as (res: http.IncomingMessage) => void) : undefined;
}

function normalizeHttpArgs(defaultProtocol: string, arg0: unknown, arg1: unknown, arg2: unknown): NormalizedHttpArgs {
  let url: URL | null = null;
  let options: LooseRecord = {};
  let callback: HttpCallback;
  if (typeof arg0 === 'string') {
    url = new URL(arg0);
    if (typeof arg1 === 'function') callback = asHttpCallback(arg1);
    else if (isRecord(arg1)) { options = { ...arg1 }; callback = asHttpCallback(arg2); }
  } else if (arg0 instanceof URL) {
    url = arg0;
    if (typeof arg1 === 'function') callback = asHttpCallback(arg1);
    else if (isRecord(arg1)) { options = { ...arg1 }; callback = asHttpCallback(arg2); }
  } else if (isRecord(arg0)) {
    options = { ...arg0 };
    callback = asHttpCallback(arg1);
  } else {
    callback = asHttpCallback(arg1);
  }

  const protocol = String(nonEmpty(options['protocol']) ?? nonEmpty(url?.protocol) ?? defaultProtocol);
  const rawHost = nonEmpty(options['hostname']) ?? nonEmpty(options['host']) ?? nonEmpty(url?.hostname) ?? 'localhost';
  const hostSplit = parseHostAndPort(String(rawHost));
  const port = Number(nonEmpty(options['port']) ?? nonEmpty(url?.port) ?? nonEmpty(hostSplit.port) ?? defaultPortForProtocol(protocol));
  return { url, options, callback, protocol, hostname: hostSplit.hostname, port };
}

function setHeaderCaseInsensitive(headers: unknown, name: string, value: string): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  const target = name.toLowerCase();
  if (isRecord(headers)) {
    for (const key of Object.keys(headers)) {
      const val = headers[key];
      if (key.toLowerCase() !== target && (typeof val === 'string' || typeof val === 'number' || Array.isArray(val))) {
        out[key] = val;
      }
    }
  }
  out[name] = value;
  return out;
}

function stripTlsOptions(options: LooseRecord): LooseRecord {
  const copy: LooseRecord = { ...options };
  for (const k of ['servername', 'rejectUnauthorized', 'ca', 'cert', 'key', 'pfx', 'passphrase', 'agent', 'createConnection']) {
    delete copy[k];
  }
  return copy;
}

type RequestInitWithDuplex = RequestInit & { duplex?: string };

function rewriteFetchRequest(
  input: string | URL | Request,
  init: RequestInitWithDuplex | undefined,
  rewrittenUrl: URL,
  originalHost: string,
): Request | { readonly url: string; readonly init: RequestInitWithDuplex } {
  if (input instanceof Request) {
    const headers = new Headers(input.headers);
    if (init?.headers) {
      const extra = new Headers(init.headers);
      for (const [k, v] of extra) headers.set(k, v);
    }
    headers.set(ORIGINAL_HOST_HEADER, originalHost);
    const nextInit: RequestInitWithDuplex = {
      method: init?.method ?? input.method,
      headers,
      redirect: init?.redirect ?? input.redirect,
      signal: init?.signal ?? input.signal,
    };
    const body = init?.body !== undefined ? init.body : input.body;
    if (body !== null && body !== undefined && nextInit.method !== 'GET' && nextInit.method !== 'HEAD') {
      nextInit.body = body;
      if (init?.duplex !== undefined) nextInit.duplex = init.duplex;
      else if (input.body !== null) nextInit.duplex = 'half';
    }
    return new Request(rewrittenUrl.href, nextInit);
  }
  const headers = new Headers(init?.headers);
  headers.set(ORIGINAL_HOST_HEADER, originalHost);
  return { url: rewrittenUrl.href, init: { ...init, headers } };
}

type NormalizedTlsArgs =
  | { readonly kind: 'ipc'; readonly path: string; readonly options: LooseRecord; readonly callback: TlsCallback }
  | { readonly kind: 'net'; readonly port: number; readonly host: string; readonly options: LooseRecord; readonly callback: TlsCallback };

function asTlsCallback(v: unknown): TlsCallback {
  return typeof v === 'function' ? (v as () => void) : undefined;
}

function normalizeTlsArgs(arg0: unknown, arg1: unknown, arg2: unknown, arg3: unknown): NormalizedTlsArgs {
  if (typeof arg0 === 'number') {
    if (typeof arg1 === 'string') {
      const opts = isRecord(arg2) ? { ...arg2 } : {};
      return { kind: 'net', port: arg0, host: arg1, options: opts, callback: asTlsCallback(arg2) ?? asTlsCallback(arg3) };
    }
    const opts = isRecord(arg1) ? { ...arg1 } : {};
    const host = String(nonEmpty(opts['host']) ?? nonEmpty(opts['servername']) ?? 'localhost');
    return { kind: 'net', port: arg0, host, options: opts, callback: asTlsCallback(arg1) ?? asTlsCallback(arg2) };
  }
  if (typeof arg0 === 'string') {
    const opts = isRecord(arg1) ? { ...arg1 } : {};
    return { kind: 'ipc', path: arg0, options: opts, callback: asTlsCallback(arg1) ?? asTlsCallback(arg2) };
  }
  const opts = isRecord(arg0) ? { ...arg0 } : {};
  if (typeof opts['path'] === 'string' && !opts['host'] && !opts['port']) {
    return { kind: 'ipc', path: opts['path'], options: opts, callback: asTlsCallback(arg1) };
  }
  const host = String(nonEmpty(opts['host']) ?? nonEmpty(opts['servername']) ?? 'localhost');
  const port = Number(nonEmpty(opts['port']) ?? 443);
  return { kind: 'net', port, host, options: opts, callback: asTlsCallback(arg1) };
}

/** Install the egress trap on fetch, node:http, node:https, and node:tls. Idempotent. */
function installEgressTrap(env: NodeJS.ProcessEnv = process.env): void {
  const g = globalThis as Record<symbol, unknown>;
  if (g[INSTALLED]) return;
  const egressMap = parseEgressMap(env['SISO_EGRESS_MAP']);
  const logPath = env['SISO_EGRESS_LOG'];

  const rawOrigFetch: unknown = Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.value;
  const origHttpRequest = http.request;
  const origHttpsRequest = https.request;
  const origTlsConnect = tls.connect;

  if (typeof rawOrigFetch === 'function') {
    const origFetch = rawOrigFetch as FetchFn;
    globalThis.fetch = function trappedFetch(input: string | URL | Request, init?: RequestInitWithDuplex): Promise<Response> {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return origFetch(input, init);
      }
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return origFetch(input, init);
      const hostname = parsed.hostname;
      const port = parsed.port !== '' ? Number(parsed.port) : defaultPortForProtocol(parsed.protocol);
      if (isLoopbackHost(hostname)) return origFetch(input, init);
      const target = lookupTarget(egressMap, hostname, port);
      if (target === undefined) {
        appendLog(logPath, { event: UNMAPPED_REFUSED, transport: 'fetch', protocol: parsed.protocol, host: hostname, port, ts: Date.now() });
        throw refusedError('fetch', hostname, port);
      }
      const rewritten = new URL(
        parsed.pathname + parsed.search + parsed.hash,
        `${target.protocol === 'tls:' ? 'https:' : target.protocol}//${target.host}`,
      );
      const originalHost = formatHostHeader(hostname, port, parsed.protocol);
      appendLog(logPath, {
        event: MAPPED_REDIRECT, transport: 'fetch', protocol: parsed.protocol, host: hostname, port, target: rewritten.origin, ts: Date.now(),
      });
      const next = rewriteFetchRequest(input, init, rewritten, originalHost);
      return next instanceof Request ? origFetch(next) : origFetch(next.url, next.init);
    };
  }

  function makeHttpWrapper(
    transport: string,
    defaultProtocol: string,
    ownOrigRequest: typeof http.request,
  ): (...args: [unknown, unknown?, unknown?]) => http.ClientRequest {
    return function trappedRequest(arg0: unknown, arg1?: unknown, arg2?: unknown): http.ClientRequest {
      const norm = normalizeHttpArgs(defaultProtocol, arg0, arg1, arg2);
      const forward = ownOrigRequest as (...a: unknown[]) => http.ClientRequest;
      if (typeof norm.options['socketPath'] === 'string' && norm.options['socketPath'].length > 0) return forward(arg0, arg1, arg2);
      if (isLoopbackHost(norm.hostname)) return forward(arg0, arg1, arg2);
      const target = lookupTarget(egressMap, norm.hostname, norm.port);
      if (target === undefined) {
        appendLog(logPath, {
          event: UNMAPPED_REFUSED, transport, protocol: norm.protocol, host: norm.hostname, port: norm.port, ts: Date.now(),
        });
        throw refusedError(transport, norm.hostname, norm.port);
      }
      const targetProtocol = target.protocol === 'https:' || target.protocol === 'tls:' ? 'https:' : 'http:';
      const targetPort = target.port !== '' ? Number(target.port) : defaultPortForProtocol(targetProtocol);
      const originalHost = formatHostHeader(norm.hostname, norm.port, norm.protocol);
      appendLog(logPath, {
        event: MAPPED_REDIRECT, transport, protocol: norm.protocol, host: norm.hostname, port: norm.port,
        target: `${targetProtocol}//${target.hostname}:${targetPort}`, ts: Date.now(),
      });
      const baseOpts = targetProtocol === 'http:' ? stripTlsOptions(norm.options) : { ...norm.options };
      const rewrittenOpts: http.RequestOptions = {
        ...baseOpts,
        protocol: targetProtocol,
        hostname: target.hostname,
        host: target.host,
        port: targetPort,
        path: typeof baseOpts['path'] === 'string' ? baseOpts['path'] : norm.url ? `${norm.url.pathname}${norm.url.search}` : '/',
        headers: setHeaderCaseInsensitive(baseOpts['headers'], ORIGINAL_HOST_HEADER, originalHost),
      };
      const sender = targetProtocol === 'https:' ? origHttpsRequest : origHttpRequest;
      return norm.callback ? sender(rewrittenOpts, norm.callback) : sender(rewrittenOpts);
    };
  }

  const trappedHttpRequest = makeHttpWrapper('http', 'http:', origHttpRequest);
  const trappedHttpsRequest = makeHttpWrapper('https', 'https:', origHttpsRequest);

  http.request = trappedHttpRequest;
  http.get = function trappedHttpGet(arg0: unknown, arg1?: unknown, arg2?: unknown): http.ClientRequest {
    const req = trappedHttpRequest(arg0, arg1, arg2);
    req.end();
    return req;
  };
  https.request = trappedHttpsRequest;
  https.get = function trappedHttpsGet(arg0: unknown, arg1?: unknown, arg2?: unknown): http.ClientRequest {
    const req = trappedHttpsRequest(arg0, arg1, arg2);
    req.end();
    return req;
  };

  tls.connect = function trappedTlsConnect(arg0: unknown, arg1?: unknown, arg2?: unknown, arg3?: unknown): tls.TLSSocket {
    const norm = normalizeTlsArgs(arg0, arg1, arg2, arg3);
    const forward = origTlsConnect as (...a: unknown[]) => tls.TLSSocket;
    if (norm.kind === 'ipc' || isLoopbackHost(norm.host)) return forward(arg0, arg1, arg2, arg3);
    const target = lookupTarget(egressMap, norm.host, norm.port);
    if (target === undefined) {
      appendLog(logPath, { event: UNMAPPED_REFUSED, transport: 'tls', protocol: 'tls:', host: norm.host, port: norm.port, ts: Date.now() });
      throw refusedError('tls', norm.host, norm.port);
    }
    const targetPort = target.port !== '' ? Number(target.port) : 443;
    appendLog(logPath, {
      event: MAPPED_REDIRECT, transport: 'tls', protocol: 'tls:', host: norm.host, port: norm.port,
      target: `tls://${target.hostname}:${targetPort}`, ts: Date.now(),
    });
    const nextOpts: tls.ConnectionOptions = { ...norm.options, host: target.hostname, port: targetPort };
    return norm.callback ? origTlsConnect(nextOpts, norm.callback) : origTlsConnect(nextOpts);
  };

  syncBuiltinESMExports();
  g[INSTALLED] = true;
}

installEgressTrap();
