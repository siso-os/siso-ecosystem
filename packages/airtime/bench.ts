// Controlled idle-vs-loaded bufferbloat benchmark (Waveform grade + Apple RPM + air/line split).
// Impure adapter using safe execFileSync/spawn with bounded timeouts and zero runtime dependencies.
import { spawn } from 'node:child_process';
import { platform } from 'node:os';
import type { BufferbloatReport, LatencySummary } from './grade.core.ts';
import { gradeBufferbloat, summarizeLatencies } from './grade.core.ts';
import { detectDefaultRoute, probePingRtts } from './probe.ts';
import type { CongestionSource, RttMs } from './types.core.ts';
import { rttMs } from './types.core.ts';

export interface BufferbloatBenchResult {
  readonly iface: string;
  readonly gatewayIp: string;
  readonly idleGateway: LatencySummary;
  readonly idleInternet: LatencySummary;
  readonly loadedGateway: LatencySummary;
  readonly loadedInternet: LatencySummary;
  readonly downloadMbps: number;
  readonly grade: BufferbloatReport;
  readonly bottleneck: CongestionSource;
}

function measureDownloadBurst(url: string, bytesTarget: number, timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    const started = performance.now();
    let totalBytes = 0;
    const child = spawn('curl', ['-sS', '-o', '/dev/null', '-w', '%{size_download}', '--max-time', String(Math.ceil(timeoutMs / 1000)), url], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, timeoutMs + 500);
    child.on('close', () => {
      clearTimeout(timer);
      const parsed = Number(out.trim());
      if (Number.isFinite(parsed) && parsed > 0) totalBytes = parsed;
      else totalBytes = Math.min(totalBytes, bytesTarget);
      const sec = Math.max(0.1, (performance.now() - started) / 1000);
      resolve(Number(((totalBytes * 8) / sec / 1_000_000).toFixed(2)));
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(0);
    });
  });
}

export async function runBufferbloatBench(reflector = '1.1.1.1', bytesTarget = 25_000_000): Promise<BufferbloatBenchResult> {
  const os = platform() === 'darwin' ? 'darwin' : 'linux';
  const route = detectDefaultRoute(os);
  const iface = route.iface ?? (os === 'darwin' ? 'en1' : 'wlan0');
  const gatewayIp = route.gateway ?? '192.168.0.1';

  const idleGateway = summarizeLatencies(probePingRtts(gatewayIp, 6, 0.2));
  const idleInternet = summarizeLatencies(probePingRtts(reflector, 6, 0.2));

  const url = `https://speed.cloudflare.com/__down?bytes=${String(bytesTarget)}`;
  // Launch 2 concurrent streams to test real multi-flow CAKE fairness while measuring latency under load.
  const dlPromise = Promise.all([
    measureDownloadBurst(url, bytesTarget, 6_000),
    measureDownloadBurst(url, bytesTarget, 6_000),
  ]);

  const loadedGwRtts = probePingRtts(gatewayIp, 10, 0.25);
  const loadedNetRtts = probePingRtts(reflector, 10, 0.25);
  const speeds = await dlPromise;
  const downloadMbps = Number((speeds[0] + speeds[1]).toFixed(1));

  const loadedGateway = summarizeLatencies(loadedGwRtts);
  const loadedInternet = summarizeLatencies(loadedNetRtts);

  const idleRef: RttMs = idleInternet.p50Ms > 0 ? idleInternet.p50Ms : rttMs(18);
  const loadedRef: RttMs = loadedInternet.p90Ms > 0 ? loadedInternet.p90Ms : idleRef;
  const grade = gradeBufferbloat(idleRef, loadedRef);

  const gwDelta = Math.max(0, loadedGateway.p90Ms - idleGateway.p50Ms);
  const netDelta = Math.max(0, loadedInternet.p90Ms - idleInternet.p50Ms);
  const lineOnlyDelta = Math.max(0, netDelta - gwDelta);

  const airBad = gwDelta >= 15;
  const lineBad = lineOnlyDelta >= 25;
  const bottleneck: CongestionSource = airBad && lineBad ? 'both' : airBad ? 'air' : lineBad ? 'line' : 'idle';

  return {
    iface,
    gatewayIp,
    idleGateway,
    idleInternet,
    loadedGateway,
    loadedInternet,
    downloadMbps,
    grade,
    bottleneck,
  };
}
