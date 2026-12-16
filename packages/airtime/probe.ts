// Impure OS & network telemetry adapter for Linux and macOS.
// Reads host stats via execFileSync (never shell-interpolated) and validates JSON via contract parseJson.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, hostname, platform } from 'node:os';
import { parseJson } from '../contract/contract.api.ts';
import type { InfraAuditReport, OrphanProcessLeak, ResourceHog, RunawayLogFile } from './audit.core.ts';
import { evaluateInfraAudit } from './audit.core.ts';
import { buildMirrorClonePlan, normalizeRemoteUrl } from './git-coalesce.core.ts';
import type { GovernorConfig, GovernorState, GovernorStepResult } from './governor.core.ts';
import { LAPTOP_DOWNLOAD_PRESET, LAPTOP_UPLOAD_PRESET, createGovernorState, stepGovernor } from './governor.core.ts';
import type { BufferbloatReport, LatencySummary, NetlogSample } from './grade.core.ts';
import { gradeBufferbloat, parseNetlogLine, summarizeLatencies } from './grade.core.ts';
import type { GuardErrorClass, GuardPreflightDecision, GuardState } from './guard.core.ts';
import { createGuardState, evaluateGuardPreflight, recordGuardResult, recordGuardSkip } from './guard.core.ts';
import type { ApiQuotaAssessment } from './quota.core.ts';
import { assessApiQuota } from './quota.core.ts';
import type { CongestionSource, HostOs, Kbps, MonotonicMs, RttMs } from './types.core.ts';
import { kbps, micros, rttMs } from './types.core.ts';
import type { ProcessTelemetry, WatchdogReport } from './watchdog.core.ts';
import { evaluateFleetHealth } from './watchdog.core.ts';

export interface HostDoctorReport {
  readonly os: HostOs;
  readonly defaultIface: string | null;
  readonly gatewayIp: string | null;
  readonly wifiSignalDbm: number | null;
  readonly wifiTxMbps: number | null;
  readonly shaperActive: boolean;
  readonly shaperIssues: readonly string[];
  readonly gatewayPing: LatencySummary;
  readonly internetPing: LatencySummary;
  readonly grade: BufferbloatReport;
}

export interface NetlogAuditSummary {
  readonly totalSamples: number;
  readonly badSamples: number;
  readonly gatewaySummary: LatencySummary;
  readonly internetSummary: LatencySummary;
  readonly maxDownMbps: number;
  readonly maxUpMbps: number;
  readonly topProcesses: readonly { readonly name: string; readonly hits: number; readonly maxMbps: number }[];
}

function runCmd(file: string, args: readonly string[], timeoutMs = 8_000): string | null {
  try {
    return execFileSync(file, [...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

export function probePingRtts(host: string, count = 6, intervalSec = 0.25): readonly number[] {
  const isMac = platform() === 'darwin';
  const args = isMac
    ? ['-c', String(count), '-i', String(intervalSec), '-W', '1000', host]
    : ['-c', String(count), '-i', String(intervalSec), '-W', '1', host];
  const out = runCmd('ping', args, Math.max(5_000, count * 1_500));
  if (out === null) return [];
  const samples: number[] = [];
  for (const line of out.split('\n')) {
    const m = /time=([\d.]+)\s*ms/.exec(line);
    if (m !== null && m[1] !== undefined) {
      const val = Number(m[1]);
      if (Number.isFinite(val)) samples.push(val);
    }
  }
  return samples;
}

export function detectDefaultRoute(os: HostOs): { readonly iface: string | null; readonly gateway: string | null } {
  if (os === 'linux') {
    const out = runCmd('ip', ['route', 'show', 'default']);
    if (out === null) return { iface: null, gateway: null };
    const gw = /via\s+([\d.]+)/.exec(out)?.[1] ?? null;
    const dev = /dev\s+(\S+)/.exec(out)?.[1] ?? null;
    return { iface: dev, gateway: gw };
  }
  const out = runCmd('route', ['-n', 'get', 'default']);
  if (out === null) return { iface: null, gateway: null };
  const gw = /gateway:\s+(\S+)/.exec(out)?.[1] ?? null;
  const dev = /interface:\s+(\S+)/.exec(out)?.[1] ?? null;
  return { iface: dev, gateway: gw };
}

function inspectLinuxShaper(dev: string): { readonly active: boolean; readonly issues: readonly string[] } {
  const raw = runCmd('tc', ['-s', '-j', 'qdisc', 'show', 'dev', dev]);
  if (raw === null) return { active: false, issues: ['tc not available or unreadable'] };
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return { active: false, issues: ['unexpected tc json output'] };
  const issues: string[] = [];
  let hasCake = false;
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (rec['kind'] === 'cake') {
      hasCake = true;
      const parent = typeof rec['parent'] === 'string' ? rec['parent'] : '';
      if (parent === '1:10') continue;
      const opts = rec['options'];
      if (typeof opts === 'object' && opts !== null) {
        const o = opts as Record<string, unknown>;
        if (o['diffserv'] === 'besteffort') issues.push('egress CAKE uses besteffort instead of diffserv4');
        if (o['ack-filter'] === 'disabled') issues.push('egress CAKE has ack-filter disabled on asymmetric link');
        if (o['raw'] === true) issues.push('egress CAKE uses raw overhead 0 instead of docsis framing');
      }
    }
  }
  const ifbRaw = runCmd('tc', ['-s', '-j', 'qdisc', 'show', 'dev', 'ifb-netcap']);
  if (ifbRaw !== null) {
    const ifbParsed = parseJson(ifbRaw);
    if (Array.isArray(ifbParsed)) {
      for (const item of ifbParsed) {
        if (typeof item !== 'object' || item === null) continue;
        const rec = item as Record<string, unknown>;
        if (rec['kind'] === 'cake') {
          const parent = typeof rec['parent'] === 'string' ? rec['parent'] : '';
          if (parent === '1:10') continue;
          const opts = rec['options'];
          if (typeof opts === 'object' && opts !== null) {
            const o = opts as Record<string, unknown>;
            if (o['ingress'] !== true) issues.push('ifb-netcap ingress CAKE is missing the ingress keyword');
            if (o['wash'] !== true) issues.push('ifb-netcap ingress CAKE is not washing untrusted ISP DSCP marks');
          }
        }
      }
    }
  }
  if (!hasCake) issues.push(`no CAKE qdisc active on ${dev}`);
  return { active: hasCake, issues };
}

function inspectLinuxWifi(dev: string): { readonly signalDbm: number | null; readonly txMbps: number | null } {
  const out = runCmd('iw', ['dev', dev, 'link']);
  if (out === null) return { signalDbm: null, txMbps: null };
  const sig = /signal:\s+(-?\d+)\s*dBm/.exec(out)?.[1];
  const tx = /tx bitrate:\s+([\d.]+)\s*MBit\/s/.exec(out)?.[1];
  return {
    signalDbm: sig !== undefined ? Number(sig) : null,
    txMbps: tx !== undefined ? Number(tx) : null,
  };
}

export function runHostDoctor(internetReflector = '1.1.1.1', pingCount = 6): HostDoctorReport {
  const os: HostOs = platform() === 'darwin' ? 'darwin' : 'linux';
  const route = detectDefaultRoute(os);
  const dev = route.iface ?? (os === 'darwin' ? 'en1' : 'wlan0');
  const gw = route.gateway ?? '192.168.0.1';

  const wifi = os === 'linux' ? inspectLinuxWifi(dev) : { signalDbm: null, txMbps: null };
  const shaper =
    os === 'linux'
      ? inspectLinuxShaper(dev)
      : { active: existsSync('/usr/local/sbin/siso-netcap'), issues: [] };

  const gwRtts = probePingRtts(gw, pingCount);
  const netRtts = probePingRtts(internetReflector, pingCount);
  const gatewayPing = summarizeLatencies(gwRtts);
  const internetPing = summarizeLatencies(netRtts);

  const baselineIdle: RttMs = internetPing.minMs > 0 ? internetPing.minMs : rttMs(18);
  const loaded: RttMs = internetPing.p95Ms > 0 ? internetPing.p95Ms : baselineIdle;

  return {
    os,
    defaultIface: route.iface,
    gatewayIp: route.gateway,
    wifiSignalDbm: wifi.signalDbm,
    wifiTxMbps: wifi.txMbps,
    shaperActive: shaper.active,
    shaperIssues: shaper.issues,
    gatewayPing,
    internetPing,
    grade: gradeBufferbloat(baselineIdle, loaded),
  };
}

export function auditNetlogFile(filePath: string, tailLines = 2_880): NetlogAuditSummary {
  if (!existsSync(filePath)) {
    const empty = summarizeLatencies([]);
    return {
      totalSamples: 0,
      badSamples: 0,
      gatewaySummary: empty,
      internetSummary: empty,
      maxDownMbps: 0,
      maxUpMbps: 0,
      topProcesses: [],
    };
  }
  const allLines = readFileSync(filePath, 'utf8').split('\n');
  const lines = allLines.length > tailLines ? allLines.slice(allLines.length - tailLines) : allLines;

  const samples: NetlogSample[] = [];
  for (const line of lines) {
    const parsed = parseNetlogLine(line);
    if (parsed !== null) samples.push(parsed);
  }

  const gwMaxes: number[] = [];
  const netMaxes: number[] = [];
  let badSamples = 0;
  let maxDownMbps = 0;
  let maxUpMbps = 0;
  const procMap = new Map<string, { hits: number; maxMbps: number }>();

  for (const s of samples) {
    gwMaxes.push(s.gwMaxMs);
    netMaxes.push(s.netMaxMs);
    if (s.gwMaxMs >= 100 || s.netMaxMs >= 150 || s.netLoss >= 2) badSamples += 1;
    if (s.dnMbps > maxDownMbps) maxDownMbps = s.dnMbps;
    if (s.upMbps > maxUpMbps) maxUpMbps = s.upMbps;
    if (s.topProcess !== null) {
      const idx = s.topProcess.lastIndexOf(':');
      const name = idx > 0 ? s.topProcess.slice(0, idx) : s.topProcess;
      const rate = idx > 0 ? Number(s.topProcess.slice(idx + 1)) : 0;
      const prev = procMap.get(name) ?? { hits: 0, maxMbps: 0 };
      procMap.set(name, {
        hits: prev.hits + 1,
        maxMbps: Math.max(prev.maxMbps, Number.isFinite(rate) ? rate : 0),
      });
    }
  }

  const topProcesses = [...procMap.entries()]
    .map(([name, stats]) => ({ name, hits: stats.hits, maxMbps: stats.maxMbps }))
    .toSorted((a, b) => b.hits - a.hits)
    .slice(0, 10);

  return {
    totalSamples: samples.length,
    badSamples,
    gatewaySummary: summarizeLatencies(gwMaxes),
    internetSummary: summarizeLatencies(netMaxes),
    maxDownMbps,
    maxUpMbps,
    topProcesses,
  };
}

export interface DualGovernorState {
  readonly upload: GovernorState;
  readonly download: GovernorState;
}

export interface ByteCounters {
  readonly tx: number;
  readonly rx: number;
}

export interface LiveGovernTick {
  readonly step: GovernorStepResult;
  readonly downStep: GovernorStepResult;
  readonly applied: boolean;
  readonly downApplied: boolean;
  readonly yieldToHouse: boolean;
  readonly achievedUpKbps: Kbps;
  readonly achievedDownKbps: Kbps;
  readonly gatewayRttMs: number;
  readonly internetRttMs: number;
}

export function readLinuxTxBytes(dev: string): number {
  const path = `/sys/class/net/${dev}/statistics/tx_bytes`;
  if (!existsSync(path)) return 0;
  const val = Number(readFileSync(path, 'utf8').trim());
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

export function readLinuxRxBytes(dev: string): number {
  const path = `/sys/class/net/${dev}/statistics/rx_bytes`;
  if (!existsSync(path)) return 0;
  const val = Number(readFileSync(path, 'utf8').trim());
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

function applyLinuxCakeHtbRate(dev: string, rateKbps: Kbps): boolean {
  const htbKbps = Math.round(rateKbps * 1.05);
  const c1 = runCmd('sudo', [
    '-n',
    'tc',
    'class',
    'change',
    'dev',
    dev,
    'parent',
    '1:',
    'classid',
    '1:20',
    'htb',
    'rate',
    `${String(htbKbps)}kbit`,
    'ceil',
    `${String(htbKbps)}kbit`,
  ]);
  const c2 = runCmd('sudo', [
    '-n',
    'tc',
    'qdisc',
    'change',
    'dev',
    dev,
    'parent',
    '1:20',
    'cake',
    'bandwidth',
    `${String(rateKbps)}kbit`,
  ]);
  return c1 !== null && c2 !== null;
}

export function applyLinuxCakeUploadRate(dev: string, rateKbps: Kbps): boolean {
  return applyLinuxCakeHtbRate(dev, rateKbps);
}

export function applyLinuxCakeDownloadRate(ifbDev: string, rateKbps: Kbps): boolean {
  return applyLinuxCakeHtbRate(ifbDev, rateKbps);
}

export interface LiveGovernOptions {
  readonly dev: string;
  readonly ifbDev?: string;
  readonly gateway: string;
  readonly reflector: string;
  readonly apply: boolean;
  readonly stateFile: string | null;
  readonly config?: GovernorConfig;
  readonly downConfig?: GovernorConfig;
}

export function runLiveGovernTick(
  prevState: DualGovernorState | null,
  prevBytes: ByteCounters,
  elapsedMs: number,
  nowMs: MonotonicMs,
  options: LiveGovernOptions,
): { readonly nextState: DualGovernorState; readonly bytes: ByteCounters; readonly tick: LiveGovernTick } {
  const upCfg = options.config ?? LAPTOP_UPLOAD_PRESET;
  const dnCfg = options.downConfig ?? LAPTOP_DOWNLOAD_PRESET;
  const ifbDev = options.ifbDev ?? 'ifb-netcap';
  const upState = prevState?.upload ?? createGovernorState(upCfg);
  const dnState = prevState?.download ?? createGovernorState(dnCfg);

  const gwRtts = probePingRtts(options.gateway, 2, 0.2);
  const netRtts = probePingRtts(options.reflector, 2, 0.2);
  const gwMs = gwRtts.length > 0 ? summarizeLatencies(gwRtts).p50Ms : 5;
  const netMs = netRtts.length > 0 ? summarizeLatencies(netRtts).p50Ms : 20;

  const isLinux = platform() === 'linux';
  const tx = isLinux ? readLinuxTxBytes(options.dev) : 0;
  const rx = isLinux ? readLinuxRxBytes(options.dev) : 0;
  const deltaTx = tx >= prevBytes.tx ? tx - prevBytes.tx : 0;
  const deltaRx = rx >= prevBytes.rx ? rx - prevBytes.rx : 0;
  const achievedUpKbps = elapsedMs > 0 ? kbps((deltaTx * 8) / elapsedMs) : kbps(0);
  const achievedDownKbps = elapsedMs > 0 ? kbps((deltaRx * 8) / elapsedMs) : kbps(0);

  const step = stepGovernor(
    upState,
    {
      now: nowMs,
      gatewayRttUs: micros(gwMs * 1_000),
      internetRttUs: micros(netMs * 1_000),
      achievedKbps: achievedUpKbps,
    },
    upCfg,
  );

  const downStep = stepGovernor(
    dnState,
    {
      now: nowMs,
      gatewayRttUs: micros(gwMs * 1_000),
      internetRttUs: micros(netMs * 1_000),
      achievedKbps: achievedDownKbps,
    },
    dnCfg,
  );

  const yieldToHouse = step.yieldToHouse && downStep.yieldToHouse;
  let applied = false;
  let downApplied = false;
  if (options.apply && isLinux) {
    if (step.rateKbps !== upState.rateKbps) {
      applied = applyLinuxCakeUploadRate(options.dev, step.rateKbps);
    }
    if (downStep.rateKbps !== dnState.rateKbps) {
      downApplied = applyLinuxCakeDownloadRate(ifbDev, downStep.rateKbps);
    }
  }

  if (options.stateFile !== null) {
    mkdirSync(dirname(options.stateFile), { recursive: true });
    writeFileSync(
      options.stateFile,
      `${JSON.stringify(
        {
          rateKbps: step.rateKbps,
          downRateKbps: downStep.rateKbps,
          congestion: step.congestion,
          yieldToHouse,
          reason: step.reason,
          downReason: downStep.reason,
          gatewayRttMs: gwMs,
          internetRttMs: netMs,
          achievedUpKbps,
          achievedDownKbps,
          applied,
          downApplied,
          updatedAtMs: nowMs,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }

  return {
    nextState: { upload: step.state, download: downStep.state },
    bytes: { tx, rx },
    tick: {
      step,
      downStep,
      applied,
      downApplied,
      yieldToHouse,
      achievedUpKbps,
      achievedDownKbps,
      gatewayRttMs: gwMs,
      internetRttMs: netMs,
    },
  };
}

function parseCongestion(val: unknown): CongestionSource {
  if (val === 'air' || val === 'line' || val === 'both' || val === 'idle') return val;
  return 'idle';
}

export function collectHostProcessTelemetry(
  netlogFile?: string | null,
  includeSystemd = true,
): readonly ProcessTelemetry[] {
  const host = hostname();
  const list: ProcessTelemetry[] = [];

  if (includeSystemd && platform() === 'linux') {
    const failed = runCmd('systemctl', ['--user', 'list-units', '--type=service', '--state=failed', '--no-legend', '--plain']);
    if (failed !== null) {
      for (const line of failed.split('\n')) {
        const unit = line.trim().split(/\s+/)[0];
        if (unit !== undefined && unit.length > 0) {
          list.push({ name: unit, pid: 0, host, sustainedMbps: 0, failuresLastHour: 25 });
        }
      }
    }
  }

  if (netlogFile !== undefined && netlogFile !== null && existsSync(netlogFile)) {
    const summary = auditNetlogFile(netlogFile, 20);
    for (const proc of summary.topProcesses) {
      list.push({
        name: proc.name,
        pid: 0,
        host,
        sustainedMbps: proc.maxMbps,
        failuresLastHour: 0,
      });
    }
  }

  return list;
}

export function runFleetWatchdog(options?: {
  readonly stateFile?: string | null;
  readonly netlogFile?: string | null;
  readonly includeSystemd?: boolean;
}): WatchdogReport {
  let congestion: CongestionSource = 'idle';
  let yieldToHouse = false;
  const statePath = options?.stateFile ?? null;
  if (statePath !== null && existsSync(statePath)) {
    const parsed = parseJson(readFileSync(statePath, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      congestion = parseCongestion(rec['congestion']);
      yieldToHouse = rec['yieldToHouse'] === true;
    }
  }
  const procs = collectHostProcessTelemetry(options?.netlogFile, options?.includeSystemd ?? true);
  return evaluateFleetHealth(procs, congestion, yieldToHouse);
}

export interface MirrorSyncResult {
  readonly remoteUrl: string;
  readonly mirrorDir: string;
  readonly mode: 'created' | 'updated';
  readonly ok: boolean;
  readonly clonedTo: string | null;
}

export function syncGitMirror(
  remoteUrl: string,
  mirrorRoot: string,
  cloneTo?: string,
  branch?: string,
): MirrorSyncResult {
  const slug = normalizeRemoteUrl(remoteUrl)
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_');
  const mirrorDir = join(mirrorRoot, `${slug}.git`);
  const plan = buildMirrorClonePlan(remoteUrl, mirrorDir, cloneTo ?? join(mirrorRoot, 'worktree'), branch);
  mkdirSync(mirrorRoot, { recursive: true });

  let mode: 'created' | 'updated' = 'updated';
  let ok = false;
  if (!existsSync(join(mirrorDir, 'HEAD'))) {
    mode = 'created';
    const out = runCmd('git', ['clone', '--mirror', '--filter=blob:none', remoteUrl, mirrorDir], 120_000);
    ok = out !== null;
  } else {
    const out = runCmd('git', [...plan.mirrorFetchArgs], 60_000);
    ok = out !== null;
  }

  let clonedTo: string | null = null;
  if (ok && cloneTo !== undefined && cloneTo.length > 0) {
    const cloned = runCmd('git', [...plan.cloneArgs], 120_000);
    if (cloned !== null) clonedTo = cloneTo;
    else ok = false;
  }

  return { remoteUrl, mirrorDir, mode, ok, clonedTo };
}

export interface GhCachedResult {
  readonly ok: boolean;
  readonly status: number;
  readonly cached: boolean;
  readonly quotaCost: 0 | 1;
  readonly etag: string | null;
  readonly body: string;
  readonly error: string | null;
}

function splitHttpResponse(raw: string): { readonly status: number; readonly headers: string; readonly body: string } {
  const sep = raw.indexOf('\r\n\r\n');
  const altSep = sep === -1 ? raw.indexOf('\n\n') : sep;
  const headerBlock = altSep === -1 ? raw : raw.slice(0, altSep);
  const body = altSep === -1 ? '' : raw.slice(altSep + (sep === -1 ? 2 : 4));
  const statusLine = headerBlock.split(/\r?\n/)[0] ?? '';
  const statusMatch = /HTTP\/[\d.]+\s+(\d{3})/.exec(statusLine);
  const status = statusMatch !== null && statusMatch[1] !== undefined ? Number(statusMatch[1]) : 0;
  return { status, headers: headerBlock, body };
}

function extractEtag(headers: string): string | null {
  for (const line of headers.split(/\r?\n/)) {
    const m = /^etag:\s*(.+)$/i.exec(line.trim());
    if (m !== null && m[1] !== undefined) return m[1].trim();
  }
  return null;
}

function writeAtomic(target: string, content: string): void {
  const tmp = `${target}.tmp.${String(process.pid)}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, target);
}

/**
 * ETag (If-None-Match) cached GitHub REST GET via `gh api -i`.
 * HTTP 304 Not Modified responses cost 0 primary GitHub REST quota while returning the exact cached JSON body.
 */
export function ghApiCached(endpoint: string, cacheDir?: string): GhCachedResult {
  const dir = cacheDir ?? join(homedir(), '.cache', 'siso-airtime', 'gh-etag');
  mkdirSync(dir, { recursive: true });
  const key = createHash('sha256').update(endpoint).digest('hex').slice(0, 24);
  const etagPath = join(dir, `${key}.etag`);
  const bodyPath = join(dir, `${key}.body`);

  const prevEtag = existsSync(etagPath) ? readFileSync(etagPath, 'utf8').trim() : '';
  const hasBody = existsSync(bodyPath);
  const args = ['api', '-i'];
  if (prevEtag.length > 0 && hasBody) {
    args.push('-H', `If-None-Match: ${prevEtag}`);
  }
  args.push(endpoint);

  let raw = '';
  try {
    raw = execFileSync('gh', args, { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err: unknown) {
    const stdout =
      typeof err === 'object' && err !== null && 'stdout' in err && typeof err.stdout === 'string'
        ? err.stdout
        : '';
    if (stdout.includes('HTTP/')) {
      raw = stdout;
    } else {
      return {
        ok: false,
        status: 0,
        cached: false,
        quotaCost: 0,
        etag: prevEtag.length > 0 ? prevEtag : null,
        body: '',
        error: err instanceof Error ? err.message : 'gh api execution failed',
      };
    }
  }

  const parsed = splitHttpResponse(raw);
  if (parsed.status === 304 && hasBody) {
    return {
      ok: true,
      status: 304,
      cached: true,
      quotaCost: 0,
      etag: prevEtag,
      body: readFileSync(bodyPath, 'utf8'),
      error: null,
    };
  }

  if (parsed.status >= 200 && parsed.status < 300) {
    const nextEtag = extractEtag(parsed.headers);
    writeAtomic(bodyPath, parsed.body);
    if (nextEtag !== null) writeAtomic(etagPath, `${nextEtag}\n`);
    return {
      ok: true,
      status: parsed.status,
      cached: false,
      quotaCost: 1,
      etag: nextEtag,
      body: parsed.body,
      error: null,
    };
  }

  return {
    ok: false,
    status: parsed.status,
    cached: false,
    quotaCost: parsed.status > 0 ? 1 : 0,
    etag: prevEtag.length > 0 ? prevEtag : null,
    body: '',
    error: `HTTP ${String(parsed.status)}`,
  };
}

export interface GitHubQuotaReport {
  readonly available: boolean;
  readonly core: ApiQuotaAssessment | null;
  readonly graphql: ApiQuotaAssessment | null;
}

function readBucket(rec: Record<string, unknown>, key: 'core' | 'graphql', nowSec: number): ApiQuotaAssessment | null {
  const b = rec[key];
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return null;
  const o = b as Record<string, unknown>;
  const limit = typeof o['limit'] === 'number' ? o['limit'] : 0;
  const used = typeof o['used'] === 'number' ? o['used'] : 0;
  const remaining = typeof o['remaining'] === 'number' ? o['remaining'] : 0;
  const reset = typeof o['reset'] === 'number' ? o['reset'] : nowSec;
  if (limit <= 0) return null;
  return assessApiQuota({ resource: key, limit, used, remaining, resetEpochSec: reset }, nowSec);
}

export function probeGitHubQuota(): GitHubQuotaReport {
  const raw = runCmd('gh', ['api', 'rate_limit'], 8_000);
  if (raw === null) return { available: false, core: null, graphql: null };
  const parsed = parseJson(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { available: false, core: null, graphql: null };
  }
  const resources = (parsed as Record<string, unknown>)['resources'];
  if (typeof resources !== 'object' || resources === null || Array.isArray(resources)) {
    return { available: false, core: null, graphql: null };
  }
  const nowSec = Math.floor(Date.now() / 1_000);
  const resRec = resources as Record<string, unknown>;
  return {
    available: true,
    core: readBucket(resRec, 'core', nowSec),
    graphql: readBucket(resRec, 'graphql', nowSec),
  };
}

export interface FleetStatusReport {
  readonly doctor: HostDoctorReport;
  readonly quota: GitHubQuotaReport;
  readonly watchdog: WatchdogReport;
  readonly governorState: Readonly<Record<string, unknown>> | null;
}

export function runFleetStatus(options?: {
  readonly stateFile?: string | null;
  readonly netlogFile?: string | null;
  readonly pingCount?: number;
}): FleetStatusReport {
  const stateFile = options?.stateFile ?? join(homedir(), '.local', 'state', 'siso-airtime', 'state.json');
  let governorState: Readonly<Record<string, unknown>> | null = null;
  if (existsSync(stateFile)) {
    const parsed = parseJson(readFileSync(stateFile, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      governorState = parsed as Record<string, unknown>;
    }
  }
  return {
    doctor: runHostDoctor('1.1.1.1', options?.pingCount ?? 4),
    quota: probeGitHubQuota(),
    watchdog: runFleetWatchdog({ stateFile, netlogFile: options?.netlogFile ?? null }),
    governorState,
  };
}

export function readFreeDiskGib(targetPath = homedir()): number {
  try {
    const st = statfsSync(targetPath);
    const bytes = Number(st.bavail) * Number(st.bsize);
    return Number((bytes / (1024 * 1024 * 1024)).toFixed(2));
  } catch {
    return 0;
  }
}

function parseElapsedHours(etime: string): number {
  const trimmed = etime.trim();
  const dayMatch = /^(\d+)-(\d+):(\d+):(\d+)$/.exec(trimmed);
  if (dayMatch !== null) {
    return Number(dayMatch[1]) * 24 + Number(dayMatch[2]) + Number(dayMatch[3]) / 60;
  }
  const hmsMatch = /^(\d+):(\d+):(\d+)$/.exec(trimmed);
  if (hmsMatch !== null) {
    return Number(hmsMatch[1]) + Number(hmsMatch[2]) / 60;
  }
  const msMatch = /^(\d+):(\d+)$/.exec(trimmed);
  if (msMatch !== null) {
    return Number(msMatch[1]) / 60;
  }
  return 0;
}

export function discoverOrphanLeaks(minAgeHours = 6): readonly OrphanProcessLeak[] {
  const out = runCmd('ps', ['-eo', 'pid=,ppid=,etime=,args='], 5_000);
  if (out === null) return [];
  const leaks: OrphanProcessLeak[] = [];
  for (const raw of out.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const m = /^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (m === null) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const ageHours = parseElapsedHours(m[3] ?? '');
    const args = m[4] ?? '';
    if (ageHours < minAgeHours) continue;

    const pgMatch = /postgres\b.*-D\s+(\/tmp\/[^\s]+)\/data/.exec(args);
    if (ppid === 1 && pgMatch !== null && pgMatch[1] !== undefined) {
      leaks.push({
        pid,
        ppid,
        kind: 'orphan_postgres',
        ageHours: Number(ageHours.toFixed(1)),
        estDiskMb: 100,
        estChildProcs: 5,
        target: pgMatch[1],
      });
      continue;
    }

    if (/ffmpeg\b.*-listen\s+1\b/.test(args) && ageHours >= Math.max(6, minAgeHours)) {
      leaks.push({
        pid,
        ppid,
        kind: 'orphan_ffmpeg',
        ageHours: Number(ageHours.toFixed(1)),
        estDiskMb: 0,
        estChildProcs: 0,
        target: 'ffmpeg -listen 1',
      });
      continue;
    }

    if (/\bnode\b.*--test\b/.test(args) && ageHours >= Math.max(12, minAgeHours)) {
      leaks.push({
        pid,
        ppid,
        kind: 'hung_test_runner',
        ageHours: Number(ageHours.toFixed(1)),
        estDiskMb: 0,
        estChildProcs: 1,
        target: args.slice(0, 80),
      });
    }
  }
  return leaks;
}

export interface ReapEntry {
  readonly pid: number;
  readonly target: string;
  readonly ageHours: number;
  readonly reaped: boolean;
}

export function reapOrphanPostgres(minAgeHours = 12, apply = false): readonly ReapEntry[] {
  const leaks = discoverOrphanLeaks(minAgeHours).filter((l) => l.kind === 'orphan_postgres' && l.ppid === 1);
  const results: ReapEntry[] = [];
  for (const leak of leaks) {
    let reaped = false;
    if (apply && leak.target.startsWith('/tmp/')) {
      try {
        process.kill(leak.pid, 'SIGTERM');
        reaped = true;
      } catch {
        reaped = false;
      }
      if (reaped) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        try {
          rmSync(leak.target, { recursive: true, force: true });
        } catch {
          reaped = true;
        }
      }
    }
    results.push({ pid: leak.pid, target: leak.target, ageHours: leak.ageHours, reaped });
  }
  return results;
}

function collectRunawayLogs(minMb = 15): readonly RunawayLogFile[] {
  const home = homedir();
  const roots = [
    join(home, 'Library', 'Logs'),
    join(home, '.local', 'state'),
    join(home, '.cache'),
  ];
  const found: RunawayLogFile[] = [];
  const minBytes = minMb * 1024 * 1024;
  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || !existsSync(dir)) return;
    let entries: readonly string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile() && name.endsWith('.log') && st.size >= minBytes) {
          found.push({ path: full, sizeMb: Number((st.size / (1024 * 1024)).toFixed(1)) });
        }
      } catch {
        continue;
      }
    }
  };
  for (const r of roots) walk(r, 0);
  return found.toSorted((a, b) => b.sizeMb - a.sizeMb).slice(0, 12);
}

function collectResourceHogs(): { readonly totalProcs: number; readonly hogs: readonly ResourceHog[] } {
  const out = runCmd('ps', ['-eo', 'pid=,pcpu=,pmem=,comm='], 5_000);
  if (out === null) return { totalProcs: 0, hogs: [] };
  const lines = out.split('\n').filter((l) => l.trim().length > 0);
  const hogs: ResourceHog[] = [];
  for (const raw of lines) {
    const m = /^(\d+)\s+([\d.]+)\s+([\d.]+)\s+(.+)$/.exec(raw.trim());
    if (m === null) continue;
    const cpu = Number(m[2]);
    const mem = Number(m[3]);
    if (cpu >= 80 || mem >= 20) {
      hogs.push({
        pid: Number(m[1]),
        name: (m[4] ?? '').split('/').at(-1) ?? '',
        cpuPercent: cpu,
        memPercent: mem,
      });
    }
  }
  return { totalProcs: lines.length, hogs };
}

export function runInfraAudit(options?: { readonly diskFloorGib?: number; readonly includeQuota?: boolean }): InfraAuditReport {
  const os: HostOs = platform() === 'darwin' ? 'darwin' : 'linux';
  const doctor = runHostDoctor('1.1.1.1', 4);
  const quota = options?.includeQuota === false ? { available: false, core: null, graphql: null } : probeGitHubQuota();
  const procs = collectResourceHogs();
  const failedUnits =
    os === 'linux'
      ? collectHostProcessTelemetry(null, true).map((p) => p.name)
      : [];

  return evaluateInfraAudit({
    host: hostname(),
    os,
    freeDiskGib: readFreeDiskGib(homedir()),
    diskFloorGib: options?.diskFloorGib ?? (os === 'darwin' ? 23 : 40),
    totalProcesses: procs.totalProcs,
    failedServices: failedUnits,
    orphanLeaks: discoverOrphanLeaks(6),
    runawayLogs: collectRunawayLogs(15),
    resourceHogs: procs.hogs,
    githubRestBurnPerHour: quota.core?.burnPerHour ?? null,
    githubRestLimit: quota.core?.limit ?? 5_000,
    wifiGrade: doctor.grade.grade,
    shaperIssues: doctor.shaperIssues,
  });
}

function parseGuardErrorClass(v: unknown): GuardErrorClass {
  if (v === 'eperm' || v === 'enoent' || v === 'disk_full' || v === 'http_404' || v === 'rate_limit_or_bot' || v === 'transient') {
    return v;
  }
  return 'none';
}

function loadGuardState(path: string, name: string): GuardState {
  if (!existsSync(path)) return createGuardState(name);
  const parsed = parseJson(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return createGuardState(name);
  const r = parsed as Record<string, unknown>;
  const num = (k: string): number => (typeof r[k] === 'number' && Number.isFinite(r[k]) ? r[k] : 0);
  return {
    name,
    runs: num('runs'),
    skipped: num('skipped'),
    consecutiveFailures: num('consecutiveFailures'),
    lastExitCode: num('lastExitCode'),
    lastErrorClass: parseGuardErrorClass(r['lastErrorClass']),
    lastErrorSummary: typeof r['lastErrorSummary'] === 'string' ? r['lastErrorSummary'] : null,
    backoffUntilEpochSec: num('backoffUntilEpochSec'),
    lastRunEpochSec: num('lastRunEpochSec'),
    lastDurationMs: num('lastDurationMs'),
  };
}

export interface GuardRunOptions {
  readonly stateDir?: string;
  readonly airtimeStateFile?: string;
  readonly minDiskGib?: number;
  readonly minGhQuota?: number;
  readonly yieldOnAir?: boolean;
}

export interface GuardRunResult {
  readonly decision: GuardPreflightDecision;
  readonly exitCode: number;
  readonly state: GuardState;
  readonly statePath: string;
}

export function runGuardedCommand(
  name: string,
  command: string,
  args: readonly string[],
  options: GuardRunOptions = {},
): GuardRunResult {
  const safeName = name.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const stateDir = options.stateDir ?? join(homedir(), '.local', 'state', 'siso-airtime', 'guards');
  mkdirSync(stateDir, { recursive: true });
  const statePath = join(stateDir, `${safeName}.json`);
  const prev = loadGuardState(statePath, safeName);
  const nowSec = Math.floor(Date.now() / 1_000);

  let congestion: CongestionSource = 'idle';
  let yieldToHouse = false;
  if (options.yieldOnAir === true) {
    const airPath = options.airtimeStateFile ?? join(homedir(), '.local', 'state', 'siso-airtime', 'state.json');
    if (existsSync(airPath)) {
      const parsed = parseJson(readFileSync(airPath, 'utf8'));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        congestion = parseCongestion(rec['congestion']);
        yieldToHouse = rec['yieldToHouse'] === true;
      }
    }
  }

  const freeDiskGib = options.minDiskGib !== undefined ? readFreeDiskGib(homedir()) : null;
  const ghRemaining = options.minGhQuota !== undefined ? (probeGitHubQuota().core?.remaining ?? null) : null;

  const decision = evaluateGuardPreflight(prev, {
    nowEpochSec: nowSec,
    ...(options.minDiskGib !== undefined ? { minDiskGib: options.minDiskGib, freeDiskGib } : {}),
    ...(options.minGhQuota !== undefined ? { minGhQuota: options.minGhQuota, ghRemaining } : {}),
    ...(options.yieldOnAir === true ? { yieldOnAir: true, congestion, yieldToHouse } : {}),
  });

  if (!decision.allowed) {
    const skipped = recordGuardSkip(prev);
    writeAtomic(statePath, `${JSON.stringify(skipped, null, 2)}\n`);
    return { decision, exitCode: 0, state: skipped, statePath };
  }

  const started = performance.now();
  const res = spawnSync(command, [...args], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] });
  const durationMs = performance.now() - started;
  const stdoutStr = typeof res.stdout === 'string' ? res.stdout : '';
  const stderrStr = typeof res.stderr === 'string' ? res.stderr : '';
  if (stdoutStr.length > 0) process.stdout.write(stdoutStr);
  if (stderrStr.length > 0) process.stderr.write(stderrStr);
  const exitCode = res.status ?? (res.error !== undefined ? 127 : 1);
  const errSample = stderrStr.length > 0 ? stderrStr : res.error?.message ?? '';
  const next = recordGuardResult(prev, exitCode, errSample, durationMs, Math.floor(Date.now() / 1_000));
  writeAtomic(statePath, `${JSON.stringify(next, null, 2)}\n`);
  return { decision, exitCode, state: next, statePath };
}

