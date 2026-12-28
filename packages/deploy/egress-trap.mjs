// Preloaded egress trap (`node --import packages/deploy/egress-trap.mjs`).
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
import { parseJson } from '../contract/contract.api.ts';

export const ORIGINAL_HOST_HEADER = 'x-siso-original-host';
export const UNMAPPED_REFUSED = 'UNMAPPED_REFUSED';
export const MAPPED_REDIRECT = 'MAPPED_REDIRECT';

const INSTALLED = Symbol.for('siso.egress-trap.installed');
const BANNED_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** True only for strict loopback hostnames / IP literals. Ambiguous encodings return false (fail closed). */
export function isLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string' || rawHost.length === 0) return false;
  const trimmed = rawHost.trim().toLowerCase();
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const host = unwrapped.endsWith('.') ? unwrapped.slice(0, -1) : unwrapped;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.startsWith('::ffff:')) {
    return isLoopbackIpv4(host.slice('::ffff:'.length));
  }
  return isLoopbackIpv4(host);
}

function isLoopbackIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  return nums[0] === 127;
}

/** Parse a `SISO_EGRESS_MAP` JSON string into a Map of lowercase host/host:port -> URL (loopback targets only). */
export function parseEgressMap(raw) {
  const out = new Map();
  if (typeof raw !== 'string' || raw.trim() === '') return out;
  const parsed = parseJson(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('egress-trap: SISO_EGRESS_MAP must be a JSON object');
  }
  for (const key of Object.keys(parsed)) {
    if (BANNED_MAP_KEYS.has(key)) {
      throw new Error(`egress-trap: forbidden SISO_EGRESS_MAP key "${key}"`);
    }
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
    const normKey = key.trim().toLowerCase().replace(/\.$/, '');
    out.set(normKey, targetUrl);
  }
  return out;
}

function appendLog(logPath, entry) {
  if (typeof logPath !== 'string' || logPath.trim() === '') return;
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

function refusedError(transport, host, port) {
  const err = new Error(`${UNMAPPED_REFUSED}: ${transport} egress to ${host}:${port} blocked by egress trap`);
  err.code = UNMAPPED_REFUSED;
  return err;
}

function lookupTarget(egressMap, host, port) {
  const normHost = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const withPort = egressMap.get(`${normHost}:${port}`);
  if (withPort !== undefined) return withPort;
  return egressMap.get(normHost);
}

function defaultPortForProtocol(protocol) {
  return protocol === 'https:' || protocol === 'tls:' ? 443 : 80;
}

function formatHostHeader(host, port, protocol) {
  const normHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const def = defaultPortForProtocol(protocol);
  return Number(port) === def ? normHost : `${normHost}:${port}`;
}

function nonEmpty(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return value;
}

function normalizeHttpArgs(defaultProtocol, arg0, arg1, arg2) {
  let url = null;
  let options = {};
  let callback;
  if (typeof arg0 === 'string') {
    url = new URL(arg0);
    if (typeof arg1 === 'function') {
      callback = arg1;
    } else if (arg1 && typeof arg1 === 'object') {
      options = { ...arg1 };
      callback = typeof arg2 === 'function' ? arg2 : undefined;
    }
  } else if (arg0 instanceof URL) {
    url = arg0;
    if (typeof arg1 === 'function') {
      callback = arg1;
    } else if (arg1 && typeof arg1 === 'object') {
      options = { ...arg1 };
      callback = typeof arg2 === 'function' ? arg2 : undefined;
    }
  } else if (arg0 && typeof arg0 === 'object') {
    options = { ...arg0 };
    callback = typeof arg1 === 'function' ? arg1 : undefined;
  } else {
    callback = typeof arg1 === 'function' ? arg1 : undefined;
  }

  const protocol = nonEmpty(options.protocol) ?? nonEmpty(url?.protocol) ?? defaultProtocol;
  const rawHost = nonEmpty(options.hostname) ?? nonEmpty(options.host) ?? nonEmpty(url?.hostname) ?? 'localhost';
  const hostSplit = parseHostAndPort(String(rawHost));
  const hostname = hostSplit.hostname;
  const port = Number(nonEmpty(options.port) ?? nonEmpty(url?.port) ?? nonEmpty(hostSplit.port) ?? defaultPortForProtocol(protocol));
  return { url, options, callback, protocol, hostname, port };
}

function parseHostAndPort(raw) {
  const s = raw.trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end !== -1) {
      const host = s.slice(1, end);
      const rest = s.slice(end + 1);
      if (rest.startsWith(':')) return { hostname: host, port: rest.slice(1) };
      return { hostname: host, port: undefined };
    }
  }
  const idx = s.lastIndexOf(':');
  if (idx !== -1 && s.indexOf(':') === idx) {
    return { hostname: s.slice(0, idx), port: s.slice(idx + 1) };
  }
  return { hostname: s, port: undefined };
}

function setHeaderCaseInsensitive(headers, name, value) {
  const out = {};
  const target = name.toLowerCase();
  if (headers && typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== target) out[key] = headers[key];
    }
  }
  out[name] = value;
  return out;
}

function stripTlsOptions(options) {
  const copy = { ...options };
  delete copy.servername;
  delete copy.rejectUnauthorized;
  delete copy.ca;
  delete copy.cert;
  delete copy.key;
  delete copy.pfx;
  delete copy.passphrase;
  delete copy.agent;
  delete copy.createConnection;
  return copy;
}

function rewriteFetchRequest(input, init, rewrittenUrl, originalHost) {
  if (input instanceof Request) {
    const headers = new Headers(input.headers);
    if (init?.headers) {
      const extra = new Headers(init.headers);
      for (const [k, v] of extra) {
        headers.set(k, v);
      }
    }
    headers.set(ORIGINAL_HOST_HEADER, originalHost);
    const nextInit = {
      method: init?.method ?? input.method,
      headers,
      redirect: init?.redirect ?? input.redirect,
      signal: init?.signal ?? input.signal,
    };
    const body = init?.body !== undefined ? init.body : input.body;
    if (body !== null && body !== undefined && nextInit.method !== 'GET' && nextInit.method !== 'HEAD') {
      nextInit.body = body;
      if (init?.duplex !== undefined) {
        nextInit.duplex = init.duplex;
      } else if (input.body !== null) {
        nextInit.duplex = 'half';
      }
    }
    return new Request(rewrittenUrl.href, nextInit);
  }
  const headers = new Headers(init?.headers);
  headers.set(ORIGINAL_HOST_HEADER, originalHost);
  return { url: rewrittenUrl.href, init: { ...init, headers } };
}

function normalizeTlsArgs(arg0, arg1, arg2, arg3) {
  if (typeof arg0 === 'number') {
    const port = arg0;
    if (typeof arg1 === 'string') {
      const opts = arg2 && typeof arg2 === 'object' ? { ...arg2 } : {};
      const cb = typeof arg2 === 'function' ? arg2 : typeof arg3 === 'function' ? arg3 : undefined;
      return { kind: 'net', port, host: arg1, options: opts, callback: cb };
    }
    const opts = arg1 && typeof arg1 === 'object' ? { ...arg1 } : {};
    const cb = typeof arg1 === 'function' ? arg1 : typeof arg2 === 'function' ? arg2 : undefined;
    return { kind: 'net', port, host: String(opts.host ?? opts.servername ?? 'localhost'), options: opts, callback: cb };
  }
  if (typeof arg0 === 'string') {
    const opts = arg1 && typeof arg1 === 'object' ? { ...arg1 } : {};
    const cb = typeof arg1 === 'function' ? arg1 : typeof arg2 === 'function' ? arg2 : undefined;
    return { kind: 'ipc', path: arg0, options: opts, callback: cb };
  }
  const opts = arg0 && typeof arg0 === 'object' ? { ...arg0 } : {};
  if (typeof opts.path === 'string' && !opts.host && !opts.port) {
    const cb = typeof arg1 === 'function' ? arg1 : undefined;
    return { kind: 'ipc', path: opts.path, options: opts, callback: cb };
  }
  const host = String(opts.host ?? opts.servername ?? 'localhost');
  const port = Number(opts.port ?? 443);
  const cb = typeof arg1 === 'function' ? arg1 : undefined;
  return { kind: 'net', port, host, options: opts, callback: cb };
}

/** Install the egress trap on fetch, node:http, node:https, and node:tls. Idempotent. */
export function installEgressTrap(env = process.env) {
  if (globalThis[INSTALLED]) return;
  const egressMap = parseEgressMap(env.SISO_EGRESS_MAP);
  const logPath = env.SISO_EGRESS_LOG;

  const origFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.value;
  const origHttpRequest = http.request;
  const origHttpsRequest = https.request;
  const origTlsConnect = tls.connect;

  if (typeof origFetch === 'function') {
    globalThis.fetch = function trappedFetch(input, init) {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return origFetch.call(this, input, init);
      }
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
        return origFetch.call(this, input, init);
      }
      const hostname = parsed.hostname;
      const port = parsed.port !== '' ? Number(parsed.port) : defaultPortForProtocol(parsed.protocol);
      if (isLoopbackHost(hostname)) {
        return origFetch.call(this, input, init);
      }
      const target = lookupTarget(egressMap, hostname, port);
      if (target === undefined) {
        appendLog(logPath, {
          event: UNMAPPED_REFUSED,
          transport: 'fetch',
          protocol: parsed.protocol,
          host: hostname,
          port,
          ts: Date.now(),
        });
        throw refusedError('fetch', hostname, port);
      }
      const rewritten = new URL(parsed.pathname + parsed.search + parsed.hash, `${target.protocol === 'tls:' ? 'https:' : target.protocol}//${target.host}`);
      const originalHost = formatHostHeader(hostname, port, parsed.protocol);
      appendLog(logPath, {
        event: MAPPED_REDIRECT,
        transport: 'fetch',
        protocol: parsed.protocol,
        host: hostname,
        port,
        target: rewritten.origin,
        ts: Date.now(),
      });
      const next = rewriteFetchRequest(input, init, rewritten, originalHost);
      if (next instanceof Request) {
        return origFetch.call(this, next);
      }
      return origFetch.call(this, next.url, next.init);
    };
  }

  function makeHttpWrapper(transport, defaultProtocol, ownOrigRequest) {
    return function trappedRequest(arg0, arg1, arg2) {
      const norm = normalizeHttpArgs(defaultProtocol, arg0, arg1, arg2);
      if (typeof norm.options.socketPath === 'string' && norm.options.socketPath.length > 0) {
        return ownOrigRequest.call(this, arg0, arg1, arg2);
      }
      if (isLoopbackHost(norm.hostname)) {
        return ownOrigRequest.call(this, arg0, arg1, arg2);
      }
      const target = lookupTarget(egressMap, norm.hostname, norm.port);
      if (target === undefined) {
        appendLog(logPath, {
          event: UNMAPPED_REFUSED,
          transport,
          protocol: norm.protocol,
          host: norm.hostname,
          port: norm.port,
          ts: Date.now(),
        });
        throw refusedError(transport, norm.hostname, norm.port);
      }
      const targetProtocol = target.protocol === 'https:' || target.protocol === 'tls:' ? 'https:' : 'http:';
      const targetPort = target.port !== '' ? Number(target.port) : defaultPortForProtocol(targetProtocol);
      const originalHost = formatHostHeader(norm.hostname, norm.port, norm.protocol);
      appendLog(logPath, {
        event: MAPPED_REDIRECT,
        transport,
        protocol: norm.protocol,
        host: norm.hostname,
        port: norm.port,
        target: `${targetProtocol}//${target.hostname}:${targetPort}`,
        ts: Date.now(),
      });
      const baseOpts = targetProtocol === 'http:' ? stripTlsOptions(norm.options) : { ...norm.options };
      const rewrittenOpts = {
        ...baseOpts,
        protocol: targetProtocol,
        hostname: target.hostname,
        host: target.host,
        port: targetPort,
        path: baseOpts.path ?? (norm.url ? `${norm.url.pathname}${norm.url.search}` : '/'),
        headers: setHeaderCaseInsensitive(baseOpts.headers, ORIGINAL_HOST_HEADER, originalHost),
      };
      const sender = targetProtocol === 'https:' ? origHttpsRequest : origHttpRequest;
      return norm.callback ? sender.call(this, rewrittenOpts, norm.callback) : sender.call(this, rewrittenOpts);
    };
  }

  const trappedHttpRequest = makeHttpWrapper('http', 'http:', origHttpRequest);
  const trappedHttpsRequest = makeHttpWrapper('https', 'https:', origHttpsRequest);

  http.request = trappedHttpRequest;
  http.get = function trappedHttpGet(arg0, arg1, arg2) {
    const req = trappedHttpRequest.call(this, arg0, arg1, arg2);
    req.end();
    return req;
  };
  https.request = trappedHttpsRequest;
  https.get = function trappedHttpsGet(arg0, arg1, arg2) {
    const req = trappedHttpsRequest.call(this, arg0, arg1, arg2);
    req.end();
    return req;
  };

  tls.connect = function trappedTlsConnect(arg0, arg1, arg2, arg3) {
    const norm = normalizeTlsArgs(arg0, arg1, arg2, arg3);
    if (norm.kind === 'ipc') {
      return origTlsConnect.call(this, arg0, arg1, arg2, arg3);
    }
    if (isLoopbackHost(norm.host)) {
      return origTlsConnect.call(this, arg0, arg1, arg2, arg3);
    }
    const target = lookupTarget(egressMap, norm.host, norm.port);
    if (target === undefined) {
      appendLog(logPath, {
        event: UNMAPPED_REFUSED,
        transport: 'tls',
        protocol: 'tls:',
        host: norm.host,
        port: norm.port,
        ts: Date.now(),
      });
      throw refusedError('tls', norm.host, norm.port);
    }
    const targetPort = target.port !== '' ? Number(target.port) : 443;
    appendLog(logPath, {
      event: MAPPED_REDIRECT,
      transport: 'tls',
      protocol: 'tls:',
      host: norm.host,
      port: norm.port,
      target: `tls://${target.hostname}:${targetPort}`,
      ts: Date.now(),
    });
    const nextOpts = {
      ...norm.options,
      host: target.hostname,
      port: targetPort,
    };
    return norm.callback ? origTlsConnect.call(this, nextOpts, norm.callback) : origTlsConnect.call(this, nextOpts);
  };

  syncBuiltinESMExports();
  globalThis[INSTALLED] = true;
}

installEgressTrap();
