// browser-fault-proxy: real loopback-only HTTP fault proxy (127.0.0.1) for deterministic browser fault drills.
// Supports in-flight & new connection drops/stalls (`cut-network`), HTTP 503 with Retry-After (`busy-503`),
// and deterministic latency + jitter injection (`slow-link`) over real TCP sockets.
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import {
  createFaultController,
  resolveBusy503Response,
  type BrowserFault,
  type BrowserFaultController,
  type FaultEvidence,
} from './browser-faults.ts';

export interface BrowserFaultProxyOptions {
  /** Loopback upstream URL (e.g. `http://127.0.0.1:4000`). Non-loopback URLs are rejected. */
  readonly upstream: string;
  readonly port?: number;
  readonly controller?: BrowserFaultController;
}

export interface BrowserFaultProxy {
  readonly url: string;
  readonly port: number;
  readonly controller: BrowserFaultController;
  inject(fault: BrowserFault): void;
  restore(): void;
  evidence(): FaultEvidence;
  close(): Promise<void>;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Assert that a URL targets a loopback host over http:// only. */
export function assertLoopbackUpstream(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypeError(`browser-faults: invalid upstream URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new TypeError(`browser-faults: upstream must use http:// on loopback, got ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`browser-faults: refusing non-loopback upstream host "${parsed.hostname}"`);
  }
  return parsed;
}

/** Start a real loopback HTTP fault proxy (`127.0.0.1`) that injects 503, connection cuts, and latency+jitter. */
export async function createBrowserFaultProxy(options: BrowserFaultProxyOptions): Promise<BrowserFaultProxy> {
  const upstreamUrl = assertLoopbackUpstream(options.upstream);
  const controller = options.controller ?? createFaultController();
  const inFlightSockets = new Set<Socket>();
  const allSockets = new Set<Socket>();
  const activeUpstream = new Set<ClientRequest>();
  const timers = new Set<NodeJS.Timeout>();
  const stalledWaiters = new Set<() => void>();
  let restoreTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const scheduleTimer = (ms: number, fn: () => void): NodeJS.Timeout => {
    const handle = setTimeout(() => {
      timers.delete(handle);
      fn();
    }, ms);
    timers.add(handle);
    return handle;
  };

  const cancelTimer = (handle: NodeJS.Timeout | null): void => {
    if (handle === null) return;
    clearTimeout(handle);
    timers.delete(handle);
  };

  const wakeStalled = (): void => {
    const waiters = [...stalledWaiters];
    stalledWaiters.clear();
    for (const wake of waiters) wake();
  };

  const doRestore = (): void => {
    cancelTimer(restoreTimer);
    restoreTimer = null;
    controller.restore();
    wakeStalled();
  };

  const dropInFlight = (): void => {
    for (const up of activeUpstream) up.destroy();
    activeUpstream.clear();
    for (const sock of inFlightSockets) sock.destroy();
    inFlightSockets.clear();
  };

  const forward = (req: IncomingMessage, res: ServerResponse): void => {
    if (closed || req.socket.destroyed || res.writableEnded) return;
    const targetPort = upstreamUrl.port === '' ? 80 : Number(upstreamUrl.port);
    const headers = { ...req.headers, host: upstreamUrl.host };
    const upReq = httpRequest(
      {
        hostname: upstreamUrl.hostname,
        port: targetPort,
        path: req.url ?? '/',
        method: req.method ?? 'GET',
        headers,
      },
      (upRes) => {
        if (res.writableEnded || req.socket.destroyed) {
          upRes.resume();
          return;
        }
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    activeUpstream.add(upReq);
    const cleanupUp = (): void => { activeUpstream.delete(upReq); };
    upReq.on('close', cleanupUp);
    upReq.on('error', () => {
      cleanupUp();
      const active = controller.active();
      if (active?.kind === 'cut-network' && (active.mode ?? 'drop') !== 'stall') {
        req.socket.destroy();
        return;
      }
      if (!res.headersSent && !res.writableEnded && !req.socket.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'bad_gateway' }));
      }
    });
    req.on('aborted', () => { upReq.destroy(); });
    req.pipe(upReq);
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const sock = req.socket;
    inFlightSockets.add(sock);
    const releaseSock = (): void => { inFlightSockets.delete(sock); };
    res.once('finish', releaseSock);
    res.once('close', releaseSock);

    const reqUrl = req.url ?? '/';
    const fault = controller.matchRequest(reqUrl);
    if (fault === null) {
      forward(req, res);
      return;
    }

    if (fault.kind === 'cut-network') {
      const mode = fault.mode ?? 'drop';
      controller.recordIntercept(reqUrl, `cut-network:${mode}`);
      if (mode === 'stall') {
        const resume = (): void => {
          stalledWaiters.delete(resume);
          if (!closed && !sock.destroyed && !res.writableEnded) forward(req, res);
        };
        stalledWaiters.add(resume);
        req.once('close', () => { stalledWaiters.delete(resume); });
        return;
      }
      sock.destroy();
      return;
    }

    if (fault.kind === 'busy-503') {
      controller.recordIntercept(reqUrl, 'busy-503');
      const reply = resolveBusy503Response(fault);
      req.resume();
      res.writeHead(reply.statusCode, {
        'content-type': reply.contentType,
        'retry-after': String(reply.retryAfterSeconds),
        'content-length': String(Buffer.byteLength(reply.body)),
      });
      res.end(reply.body);
      return;
    }

    if (fault.kind === 'slow-link') {
      const delayMs = controller.nextDelayMs();
      controller.recordIntercept(reqUrl, `slow-link:${String(delayMs)}ms`);
      if (delayMs <= 0) {
        forward(req, res);
        return;
      }
      let cancelled = false;
      const handle = scheduleTimer(delayMs, () => {
        if (!cancelled) forward(req, res);
      });
      req.once('close', () => {
        if (!res.writableEnded) {
          cancelled = true;
          cancelTimer(handle);
        }
      });
      return;
    }

    forward(req, res);
  };

  const server: Server = createServer(handleRequest);
  server.on('connection', (sock) => {
    allSockets.add(sock);
    sock.once('close', () => { allSockets.delete(sock); });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    port: addr.port,
    controller,
    inject(fault: BrowserFault) {
      cancelTimer(restoreTimer);
      restoreTimer = null;
      controller.inject(fault);
      if (fault.kind === 'cut-network' && (fault.mode ?? 'drop') !== 'stall') {
        dropInFlight();
      }
      if (fault.durationMs !== undefined && fault.durationMs > 0) {
        restoreTimer = scheduleTimer(fault.durationMs, () => {
          doRestore();
        });
      }
    },
    restore: doRestore,
    evidence: () => controller.evidence(),
    async close() {
      if (closed) return;
      closed = true;
      cancelTimer(restoreTimer);
      restoreTimer = null;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      stalledWaiters.clear();
      for (const up of activeUpstream) up.destroy();
      activeUpstream.clear();
      for (const sock of allSockets) sock.destroy();
      allSockets.clear();
      inFlightSockets.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose(); });
      });
    },
  };
}
