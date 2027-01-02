#!/usr/bin/env node
// run-browser-faults: runnable CLI for Bedrock's generic real-browser fault-injection primitives.
//   node packages/testloop/bin/run-browser-faults.ts describe <cut-network|busy-503|slow-link|device-revoked> [flags] [--json]
//   node packages/testloop/bin/run-browser-faults.ts self-test [--json]
//   node packages/testloop/bin/run-browser-faults.ts proxy --upstream http://127.0.0.1:<port> [--port 0] [--fault <kind>] [...]
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  BROWSER_FAULTS_SCHEMA,
  buildCdpFaultCommands,
  buildCdpRestoreCommands,
  buildDeviceRevokedInitScript,
  type BrowserFault,
  type CutNetworkMode,
  type DeviceRevokedReason,
  type RevokableDevice,
} from '../browser-faults.ts';
import { createBrowserFaultProxy } from '../browser-fault-proxy.ts';

export interface BrowserFaultsIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

const REAL_IO: BrowserFaultsIo = {
  out: (s) => { process.stdout.write(s); },
  err: (s) => { process.stderr.write(s); },
};

const USAGE = [
  'usage: browser-faults describe <cut-network|busy-503|slow-link|device-revoked> [--mode drop|abort|stall]',
  '         [--duration-ms N] [--retry-after N] [--latency-ms N] [--jitter-ms N] [--devices camera,microphone]',
  '         [--url-pattern PAT] [--json]',
  '       browser-faults self-test [--json]',
  '       browser-faults proxy --upstream http://127.0.0.1:PORT [--port 0] [--fault <kind>] [...]',
].join('\n');

const VALID_DEVICES: ReadonlySet<string> = new Set(['camera', 'microphone', 'geolocation', 'notifications']);

function flagValue(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx < 0 ? undefined : argv[idx + 1];
}

function parseNumberFlag(argv: readonly string[], name: string): number | undefined {
  const raw = flagValue(argv, name);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) throw new RangeError(`invalid ${name}: ${raw}`);
  return parsed;
}

/** Parse CLI flags into a typed `BrowserFault` descriptor. */
export function parseFaultSpec(kind: string, argv: readonly string[]): BrowserFault {
  const durationMs = parseNumberFlag(argv, '--duration-ms');
  const urlPattern = flagValue(argv, '--url-pattern');
  switch (kind) {
    case 'cut-network': {
      const modeRaw = flagValue(argv, '--mode') ?? 'drop';
      if (modeRaw !== 'drop' && modeRaw !== 'abort' && modeRaw !== 'stall') {
        throw new TypeError(`invalid --mode: ${modeRaw}`);
      }
      const mode: CutNetworkMode = modeRaw;
      return {
        kind: 'cut-network',
        mode,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(urlPattern !== undefined ? { urlPattern } : {}),
      };
    }
    case 'busy-503': {
      const retryAfterSeconds = parseNumberFlag(argv, '--retry-after');
      const body = flagValue(argv, '--body');
      return {
        kind: 'busy-503',
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(urlPattern !== undefined ? { urlPattern } : {}),
      };
    }
    case 'slow-link': {
      const latencyMs = parseNumberFlag(argv, '--latency-ms') ?? 150;
      const jitterMs = parseNumberFlag(argv, '--jitter-ms');
      const seed = parseNumberFlag(argv, '--seed');
      return {
        kind: 'slow-link',
        latencyMs,
        ...(jitterMs !== undefined ? { jitterMs } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(urlPattern !== undefined ? { urlPattern } : {}),
      };
    }
    case 'device-revoked': {
      const rawDevices = (flagValue(argv, '--devices') ?? 'camera,microphone').split(',').map((s) => s.trim()).filter(Boolean);
      const devices: RevokableDevice[] = [];
      for (const d of rawDevices) {
        if (!VALID_DEVICES.has(d)) throw new TypeError(`invalid device: ${d}`);
        devices.push(d as RevokableDevice);
      }
      const rawReason = flagValue(argv, '--reason') ?? 'NotAllowedError';
      if (rawReason !== 'NotAllowedError' && rawReason !== 'NotFoundError' && rawReason !== 'NotReadableError') {
        throw new TypeError(`invalid --reason: ${rawReason}`);
      }
      const reason: DeviceRevokedReason = rawReason;
      const origin = flagValue(argv, '--origin');
      return {
        kind: 'device-revoked',
        devices,
        reason,
        ...(origin !== undefined ? { origin } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
    default:
      throw new TypeError(`unknown fault kind "${kind}"`);
  }
}

/** Execute a live loopback self-test proving 503, slow-link latency, and cut-network drop + restore over 127.0.0.1. */
export async function runLoopbackSelfTest(): Promise<{
  readonly schema: typeof BROWSER_FAULTS_SCHEMA;
  readonly ok: boolean;
  readonly baselineStatus: number;
  readonly busy503Status: number;
  readonly busy503RetryAfter: string | null;
  readonly slowLinkElapsedMs: number;
  readonly cutDropped: boolean;
  readonly recoveredStatus: number;
  readonly interceptedCount: number;
}> {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((ok) => { upstream.listen(0, '127.0.0.1', ok); });
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = await createBrowserFaultProxy({ upstream: `http://127.0.0.1:${String(upPort)}` });

  try {
    const baseRes = await fetch(`${proxy.url}/health`, { signal: AbortSignal.timeout(3_000) });
    const baselineStatus = baseRes.status;
    await baseRes.text();

    proxy.inject({ kind: 'busy-503', retryAfterSeconds: 7 });
    const busyRes = await fetch(`${proxy.url}/api/work`, { signal: AbortSignal.timeout(3_000) });
    const busy503Status = busyRes.status;
    const busy503RetryAfter = busyRes.headers.get('retry-after');
    await busyRes.text();

    proxy.inject({ kind: 'slow-link', latencyMs: 60, jitterMs: 10, seed: 42 });
    const slowStart = performance.now();
    const slowRes = await fetch(`${proxy.url}/api/slow`, { signal: AbortSignal.timeout(3_000) });
    const slowLinkElapsedMs = Math.round(performance.now() - slowStart);
    await slowRes.text();

    proxy.inject({ kind: 'cut-network', mode: 'drop' });
    let cutDropped = false;
    try {
      const cutRes = await fetch(`${proxy.url}/api/cut`, { signal: AbortSignal.timeout(2_000) });
      await cutRes.text();
    } catch {
      cutDropped = true;
    }

    proxy.restore();
    const recRes = await fetch(`${proxy.url}/health`, { signal: AbortSignal.timeout(3_000) });
    const recoveredStatus = recRes.status;
    await recRes.text();

    const ev = proxy.evidence();
    const ok = baselineStatus === 200
      && busy503Status === 503
      && busy503RetryAfter === '7'
      && slowLinkElapsedMs >= 50
      && cutDropped
      && recoveredStatus === 200
      && ev.interceptedCount >= 3;

    return {
      schema: BROWSER_FAULTS_SCHEMA,
      ok,
      baselineStatus,
      busy503Status,
      busy503RetryAfter,
      slowLinkElapsedMs,
      cutDropped,
      recoveredStatus,
      interceptedCount: ev.interceptedCount,
    };
  } finally {
    await proxy.close();
    await new Promise<void>((ok) => { upstream.close(() => { ok(); }); });
  }
}

export async function runBrowserFaultsCli(argv: readonly string[], io: BrowserFaultsIo = REAL_IO): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    io.out(`${USAGE}\n`);
    return sub ? 0 : 2;
  }
  const json = rest.includes('--json');

  if (sub === 'describe') {
    const kind = rest[0];
    if (!kind || kind.startsWith('-')) {
      io.err(`browser-faults describe: missing fault kind\n${USAGE}\n`);
      return 2;
    }
    try {
      const fault = parseFaultSpec(kind, rest.slice(1));
      const payload = {
        schema: BROWSER_FAULTS_SCHEMA,
        fault,
        cdpActivate: buildCdpFaultCommands(fault),
        cdpRestore: buildCdpRestoreCommands(fault),
        ...(fault.kind === 'device-revoked' ? { initScriptLength: buildDeviceRevokedInitScript(fault).length } : {}),
      };
      io.out(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    } catch (e) {
      io.err(`browser-faults: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }

  if (sub === 'self-test') {
    const report = await runLoopbackSelfTest();
    if (json) io.out(`${JSON.stringify(report, null, 2)}\n`);
    else {
      const verdict = report.ok ? 'PASS' : 'FAIL';
      io.out(
        `${verdict}  browser-faults self-test: 503=${String(report.busy503Status)} retry-after=${String(report.busy503RetryAfter)} `
          + `slow=${String(report.slowLinkElapsedMs)}ms cut=${String(report.cutDropped)} `
          + `recovered=${String(report.recoveredStatus)} intercepted=${String(report.interceptedCount)}\n`,
      );
    }
    return report.ok ? 0 : 1;
  }

  if (sub === 'proxy') {
    const upstream = flagValue(rest, '--upstream');
    if (upstream === undefined) {
      io.err(`browser-faults proxy: --upstream http://127.0.0.1:PORT is required\n${USAGE}\n`);
      return 2;
    }
    try {
      const port = parseNumberFlag(rest, '--port') ?? 0;
      const proxy = await createBrowserFaultProxy({ upstream, port });
      const faultKind = flagValue(rest, '--fault');
      if (faultKind !== undefined) proxy.inject(parseFaultSpec(faultKind, rest));
      io.out(`${JSON.stringify({ schema: BROWSER_FAULTS_SCHEMA, listening: proxy.url, upstream, active: proxy.evidence().active })}\n`);
      try {
        await new Promise<void>((done) => {
          const stop = (): void => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            done();
          };
          process.on('SIGINT', stop);
          process.on('SIGTERM', stop);
        });
      } finally {
        await proxy.close();
      }
      return 0;
    } catch (e) {
      io.err(`browser-faults proxy: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }

  io.err(`browser-faults: unknown subcommand "${sub}"\n${USAGE}\n`);
  return 2;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await runBrowserFaultsCli(process.argv.slice(2));
}
