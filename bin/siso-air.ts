#!/usr/bin/env node
// siso-air: SISO Wi-Fi, Airtime Physics & GitHub Quota OS CLI.
//   siso-air status [--json]                      1-screen Wi-Fi + CAKE + GitHub quota + watchdog cockpit
//   siso-air doctor [--pings N] [--json]          live host Wi-Fi/shaper audit + bufferbloat grade
//   siso-air bench [--bytes N] [--json]           idle-vs-loaded multi-flow bufferbloat benchmark
//   siso-air quota [--require-remaining N]        live GitHub REST/GraphQL quota, burn rate & reserve gate
//   siso-air gh-get <endpoint> [--cache-dir D]    0-quota ETag-304 cached GitHub REST GET
//   siso-air setup [--os linux|darwin] [--capped] print idempotent uncapped/CAKE host setup commands
//   siso-air plan <linux|darwin> [--wired]        print CAKE / split-pipe shaper plan
//   siso-air govern [--dev IF] [--apply]          dual-direction adaptive RTT CAKE governor + Dad Mode
//   siso-air watchdog [--state F] [--netlog F]    fleet runaway-loop & congestion health check
//   siso-air mirror <url> [--dir D] [--clone-to P] grokmirror shared bare mirror + partial clone
//   siso-air audit-netlog <path> [--lines N]      summarize netlog lag spikes and top talkers
//   siso-air catalog [--category CAT]             list vetted GitHub Wi-Fi/SQM/bufferbloat repos
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  auditNetlogFile,
  buildLinuxShaperPlan,
  buildMacShaperPlan,
  defaultLaptopShaperSpec,
  defaultMiniShaperSpec,
  detectDefaultRoute,
  filterCatalog,
  ghApiCached,
  probeGitHubQuota,
  readLinuxRxBytes,
  readLinuxTxBytes,
  reapOrphanPostgres,
  runBufferbloatBench,
  runFleetStatus,
  runFleetWatchdog,
  runGuardedCommand,
  runHostDoctor,
  runInfraAudit,
  runLiveGovernTick,
  syncGitMirror,
  type ByteCounters,
  type DualGovernorState,
  type MonotonicMs,
  type ToolCategory,
} from '../packages/airtime/index.ts';

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

function usage(): void {
  out('Usage: siso-air <status|audit|guard|reap|doctor|bench|quota|gh-get|setup|plan|govern|watchdog|mirror|audit-netlog|catalog>');
  out('  status [--json]                                 1-screen Wi-Fi + CAKE + GitHub quota + watchdog cockpit');
  out('  audit [--disk-floor N] [--no-quota] [--json]    0-100 host efficiency X-ray & ranked ROI fix queue');
  out('  guard <name> [opts] -- <cmd...>                 circuit-breaker + disk/quota/airtime guard for any cron');
  out('  reap [--min-age-hours N] [--apply] [--json]     reap PPID=1 orphaned /tmp test postgres leaks (dry-run default)');
  out('  doctor [--pings N] [--json]                     probe gateway/internet RTT, shaper flags, grade');
  out('  bench [--bytes N] [--reflector IP] [--json]     run controlled multi-flow bufferbloat benchmark');
  out('  quota [--require-remaining N] [--json]          check GitHub REST/GraphQL quota, burn rate & reserve');
  out('  gh-get <endpoint> [--cache-dir D] [--meta]      0-quota ETag-304 cached GitHub REST GET');
  out('  setup [--os linux|darwin] [--wired] [--capped]  emit idempotent host setup commands');
  out('  plan <linux|darwin> [--wired] [--json]          generate CAKE (Linux) or split-pipe (macOS) plan');
  out('  govern [--dev IF] [--apply] [--daemon] [--state F]  dual-direction adaptive CAKE + Dad Mode');
  out('  watchdog [--state F] [--netlog F] [--json]      evaluate runaway loops & congestion health');
  out('  mirror <url> [--dir D] [--clone-to P] [--branch B]  sync shared bare git mirror + partial clone');
  out('  audit-netlog <file> [--lines N] [--json]        summarize netlog spikes and top offenders');
  out('  catalog [--category CAT] [--json]               list vetted GitHub Wi-Fi/SQM repos');
}

function parseIntFlag(args: readonly string[], flag: string, fallback: number): number {
  const idx = args.indexOf(flag);
  if (idx === -1) return fallback;
  const val = Number(args[idx + 1]);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : fallback;
}

function parseStringFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const val = args[idx + 1];
  return val !== undefined && !val.startsWith('-') ? val : undefined;
}

function cmdAudit(rest: readonly string[], asJson: boolean): number {
  const floor = parseIntFlag(rest, '--disk-floor', 0);
  const includeQuota = !rest.includes('--no-quota');
  const report = runInfraAudit({
    ...(floor > 0 ? { diskFloorGib: floor } : {}),
    includeQuota,
  });
  if (asJson) {
    out(JSON.stringify(report, null, 2));
    return 0;
  }
  out(
    `=== SISO Infra Efficiency Audit (${report.host} · ${report.os}) ===\n` +
      `Score: ${String(report.score)}/100 (Grade ${report.grade}) | ` +
      `Leaked procs: ${String(report.leakedProcesses)} | Reclaimable: ${String(report.reclaimableMb)} MB`,
  );
  if (report.findings.length === 0) {
    out('  Clean: no leaks, crash-loops, runaway logs, disk pressure, or quota/Wi-Fi bottlenecks.');
    return 0;
  }
  for (const f of report.findings) {
    out(`  [${f.severity.toUpperCase()} -${String(f.penalty)}] ${f.title}`);
    out(`    detail: ${f.detail}`);
    out(`    fix:    ${f.remediation}`);
  }
  return report.score < 60 ? 1 : 0;
}

function cmdGuard(rest: readonly string[], asJson: boolean): number {
  const sep = rest.indexOf('--');
  const name = rest[0];
  if (name === undefined || name.startsWith('-') || sep === -1 || rest[sep + 1] === undefined) {
    process.stderr.write(
      'siso-air guard: usage: siso-air guard <name> [--min-disk-gib N] [--min-gh-quota N] [--yield-on-air] -- <cmd...>\n',
    );
    return 2;
  }
  const optArgs = rest.slice(1, sep);
  const cmdBin = rest[sep + 1] ?? '';
  const cmdArgs = rest.slice(sep + 2);
  const minDiskGib = parseIntFlag(optArgs, '--min-disk-gib', 0);
  const minGhQuota = parseIntFlag(optArgs, '--min-gh-quota', 0);
  const stateDir = parseStringFlag(optArgs, '--state-dir');
  const yieldOnAir = optArgs.includes('--yield-on-air');
  const res = runGuardedCommand(name, cmdBin, cmdArgs, {
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(minDiskGib > 0 ? { minDiskGib } : {}),
    ...(minGhQuota > 0 ? { minGhQuota } : {}),
    yieldOnAir,
  });
  if (asJson) {
    out(JSON.stringify(res, null, 2));
  } else if (!res.decision.allowed) {
    out(`[guard:${name}] skipped (${res.decision.kind}): ${res.decision.reason}`);
  }
  return res.exitCode;
}

function cmdReap(rest: readonly string[], asJson: boolean): number {
  const minAgeHours = parseIntFlag(rest, '--min-age-hours', 12);
  const apply = rest.includes('--apply');
  const items = reapOrphanPostgres(minAgeHours, apply);
  if (asJson) {
    out(JSON.stringify({ apply, minAgeHours, items }, null, 2));
    return 0;
  }
  if (items.length === 0) {
    out(`reap: 0 PPID=1 orphaned /tmp test postgres servers older than ${String(minAgeHours)}h.`);
    return 0;
  }
  for (const it of items) {
    out(`  ${apply ? (it.reaped ? '[REAPED]' : '[FAILED]') : '[DRY-RUN]'} pid=${String(it.pid)} age=${it.ageHours.toFixed(1)}h dir=${it.target}`);
  }
  if (!apply) out('Re-run with --apply to stop these PPID=1 orphaned test clusters and remove their /tmp data dirs.');
  return 0;
}

function cmdStatus(rest: readonly string[], asJson: boolean): number {
  const netlogFile = parseStringFlag(rest, '--netlog') ?? null;
  const status = runFleetStatus({ netlogFile });
  if (asJson) {
    out(JSON.stringify(status, null, 2));
    return 0;
  }
  const d = status.doctor;
  out(`=== SISO Airtime Status (${d.os} · ${d.defaultIface ?? 'unknown'} -> ${d.gatewayIp ?? 'unknown'}) ===`);
  if (d.wifiSignalDbm !== null) {
    out(`Wi-Fi:    ${String(d.wifiSignalDbm)} dBm | tx=${String(d.wifiTxMbps ?? '?')} Mbps | shaper=${String(d.shaperActive)}`);
  } else {
    out(`Link:     shaper=${String(d.shaperActive)}`);
  }
  out(
    `Latency:  gw p50=${String(d.gatewayPing.p50Ms)}ms (p95 ${String(d.gatewayPing.p95Ms)}ms) | ` +
      `net p50=${String(d.internetPing.p50Ms)}ms (p95 ${String(d.internetPing.p95Ms)}ms) | ` +
      `Grade ${d.grade.grade} (~${String(d.grade.rpm)} RPM)`,
  );
  if (status.governorState !== null) {
    const up = typeof status.governorState['rateKbps'] === 'number' ? status.governorState['rateKbps'] : 0;
    const dn = typeof status.governorState['downRateKbps'] === 'number' ? status.governorState['downRateKbps'] : 0;
    const cg = typeof status.governorState['congestion'] === 'string' ? status.governorState['congestion'] : 'idle';
    const dad = status.governorState['yieldToHouse'] === true;
    out(`Governor: up=${String(up)}kbps dn=${String(dn)}kbps | congestion=${cg} | dadMode=${String(dad)}`);
  }
  if (status.quota.available && status.quota.core !== null) {
    const c = status.quota.core;
    const g = status.quota.graphql;
    out(
      `GitHub:   REST ${String(c.used)}/${String(c.limit)} (${String(c.burnPerHour)}/hr, ` +
        `reset ${String(c.minutesToReset)}m, ${c.health.toUpperCase()}/${c.policy})` +
        (g !== null ? ` | GraphQL ${String(g.used)}/${String(g.limit)} (${String(g.burnPerHour)}/hr)` : ''),
    );
  } else {
    out('GitHub:   unavailable (gh not logged in or offline)');
  }
  out(`Watchdog: ${status.watchdog.status.toUpperCase()} (${String(status.watchdog.findings.length)} finding(s))`);
  for (const f of status.watchdog.findings) {
    out(`  [${f.severity.toUpperCase()}] ${f.action} -> ${f.target}: ${f.reason}`);
  }
  return status.watchdog.status === 'critical' ? 1 : 0;
}

function cmdQuota(rest: readonly string[], asJson: boolean): number {
  const minRem = parseIntFlag(rest, '--require-remaining', 0);
  const report = probeGitHubQuota();
  if (asJson) {
    out(JSON.stringify(report, null, 2));
  } else if (!report.available || report.core === null) {
    out('GitHub quota: unavailable');
  } else {
    const c = report.core;
    const exh = c.minutesToExhaust !== null ? `${String(c.minutesToExhaust)}m to exhaust` : 'idle';
    out(
      `REST core: ${String(c.used)}/${String(c.limit)} (${String(c.remaining)} left, ${String(c.burnPerHour)}/hr, ` +
        `reset in ${String(c.minutesToReset)}m, ${exh}) [${c.health.toUpperCase()} -> ${c.policy}]`,
    );
    if (report.graphql !== null) {
      const g = report.graphql;
      out(
        `GraphQL:   ${String(g.used)}/${String(g.limit)} (${String(g.remaining)} left, ${String(g.burnPerHour)}/hr, ` +
          `reset in ${String(g.minutesToReset)}m) [${g.health.toUpperCase()} -> ${g.policy}]`,
      );
    }
  }
  if (minRem > 0 && (report.core === null || report.core.remaining < minRem)) return 1;
  return report.available ? 0 : 1;
}

function cmdGhGet(rest: readonly string[], asJson: boolean): number {
  const endpoint = rest[0];
  if (endpoint === undefined || endpoint.startsWith('-')) {
    process.stderr.write('siso-air gh-get: provide a GitHub REST endpoint (e.g. repos/owner/repo/actions/runners)\n');
    return 2;
  }
  const cacheDir = parseStringFlag(rest, '--cache-dir');
  const showMeta = rest.includes('--meta');
  const res = ghApiCached(endpoint, cacheDir);
  if (showMeta || asJson) {
    out(
      JSON.stringify(
        {
          ok: res.ok,
          status: res.status,
          cached: res.cached,
          quotaCost: res.quotaCost,
          etag: res.etag,
          error: res.error,
        },
        null,
        2,
      ),
    );
    return res.ok ? 0 : 1;
  }
  if (!res.ok) {
    process.stderr.write(`siso-air gh-get: ${res.error ?? 'failed'} (${endpoint})\n`);
    return 1;
  }
  process.stdout.write(res.body);
  return 0;
}

function cmdSetup(rest: readonly string[]): number {
  const osArg = parseStringFlag(rest, '--os') ?? (process.platform === 'darwin' ? 'darwin' : 'linux');
  const wired = rest.includes('--wired');
  const capped = rest.includes('--capped');
  if (osArg === 'darwin') {
    out('# SISO Airtime macOS Setup (uncapped Wi-Fi by default + zero-AWDL + LEDBAT)');
    out('# 1. Suppress off-channel AirDrop scans on headless Wi-Fi (0 speed loss, stops 100ms+ spikes):');
    out('sudo ifconfig awdl0 down');
    if (!capped) {
      out('# 2. Ensure no legacy dummynet speed cap is choking agents:');
      out('sudo pfctl -q -a com.apple/siso-netcap -F all 2>/dev/null || true; sudo dnctl -q flush 2>/dev/null || true');
    } else {
      const plan = buildMacShaperPlan(defaultMiniShaperSpec(wired ? 'en0' : 'en1', wired ? 'wired' : 'wifi'));
      for (const c of plan.commands) out(`sudo ${c}`);
    }
    out('# 3. Mark background sync/backup LaunchAgents with ProcessType=Background (XNU LEDBAT auto-yield).');
    out('# 4. Wrap polling scripts with `siso-air gh-get <endpoint>` for 0-quota GitHub HTTP 304 caching.');
    return 0;
  }
  const plan = buildLinuxShaperPlan(defaultLaptopShaperSpec('wlan0', !wired));
  out('# SISO Airtime Linux Setup (full-line CAKE diffserv4 + nftables siso-bulk.slice + adaptive governor)');
  for (const [k, v] of Object.entries(plan.sysctls)) out(`sudo sysctl -w ${k}=${v}`);
  for (const c of plan.commands) out(`sudo ${c}`);
  if (plan.nftablesSnippet !== null) {
    out('\n# Load /etc/nftables-siso-qos.nft:');
    out(plan.nftablesSnippet);
  }
  out('\n# Start adaptive dual-direction governor:');
  out('siso-air govern --apply --daemon --state ~/.local/state/siso-airtime/state.json');
  return 0;
}

export async function runAirCli(argv: readonly string[]): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  const asJson = rest.includes('--json');

  if (cmd === undefined || cmd === '-h' || cmd === '--help') {
    usage();
    return 0;
  }
  if (cmd === 'audit') return cmdAudit(rest, asJson);
  if (cmd === 'guard') return cmdGuard(rest, asJson);
  if (cmd === 'reap') return cmdReap(rest, asJson);
  if (cmd === 'status') return cmdStatus(rest, asJson);
  if (cmd === 'quota') return cmdQuota(rest, asJson);
  if (cmd === 'gh-get') return cmdGhGet(rest, asJson);
  if (cmd === 'setup') return cmdSetup(rest);

  if (cmd === 'doctor') {
    const pings = parseIntFlag(rest, '--pings', 6);
    const report = runHostDoctor('1.1.1.1', pings);
    if (asJson) {
      out(JSON.stringify(report, null, 2));
      return 0;
    }
    out(`Host: ${report.os} | iface=${report.defaultIface ?? 'unknown'} | gw=${report.gatewayIp ?? 'unknown'}`);
    if (report.wifiSignalDbm !== null) {
      out(`Wi-Fi: ${String(report.wifiSignalDbm)} dBm | tx=${String(report.wifiTxMbps ?? '?')} Mbps`);
    }
    out(`Gateway RTT: p50=${String(report.gatewayPing.p50Ms)}ms p95=${String(report.gatewayPing.p95Ms)}ms max=${String(report.gatewayPing.maxMs)}ms`);
    out(`Internet RTT: p50=${String(report.internetPing.p50Ms)}ms p95=${String(report.internetPing.p95Ms)}ms max=${String(report.internetPing.maxMs)}ms`);
    out(`Bufferbloat grade: ${report.grade.grade} (delta +${String(report.grade.deltaMs)}ms, ~${String(report.grade.rpm)} RPM)`);
    out(`Shaper active: ${String(report.shaperActive)}`);
    for (const issue of report.shaperIssues) out(`  ! ${issue}`);
    return 0;
  }

  if (cmd === 'bench') {
    const bytesTarget = parseIntFlag(rest, '--bytes', 25_000_000);
    const reflector = parseStringFlag(rest, '--reflector') ?? '1.1.1.1';
    const result = await runBufferbloatBench(reflector, bytesTarget);
    if (asJson) {
      out(JSON.stringify(result, null, 2));
      return 0;
    }
    out(`Interface: ${result.iface} | Gateway: ${result.gatewayIp} | Throughput: ${result.downloadMbps.toFixed(1)} Mbit/s`);
    out(
      `Gateway RTT:  idle p50=${String(result.idleGateway.p50Ms)}ms -> loaded p90=${String(result.loadedGateway.p90Ms)}ms ` +
        `(max ${String(result.loadedGateway.maxMs)}ms)`,
    );
    out(
      `Internet RTT: idle p50=${String(result.idleInternet.p50Ms)}ms -> loaded p90=${String(result.loadedInternet.p90Ms)}ms ` +
        `(max ${String(result.loadedInternet.maxMs)}ms)`,
    );
    out(
      `Grade: ${result.grade.grade} (delta +${String(result.grade.deltaMs)}ms, ~${String(result.grade.rpm)} RPM) | bottleneck=${result.bottleneck}`,
    );
    return 0;
  }

  if (cmd === 'plan') {
    const target = rest[0];
    const wired = rest.includes('--wired');
    if (target !== 'linux' && target !== 'darwin') {
      process.stderr.write('siso-air plan: specify linux or darwin\n');
      return 2;
    }
    const plan =
      target === 'linux'
        ? buildLinuxShaperPlan(defaultLaptopShaperSpec('wlan0', !wired))
        : buildMacShaperPlan(defaultMiniShaperSpec(wired ? 'en0' : 'en1', wired ? 'wired' : 'wifi'));
    if (asJson) {
      out(JSON.stringify(plan, null, 2));
      return 0;
    }
    out(`# SISO Airtime ${target} shaper plan (${wired ? 'wired' : 'wifi'})`);
    for (const note of plan.notes) out(`# - ${note}`);
    for (const c of plan.commands) out(c);
    if (plan.nftablesSnippet !== null) {
      out('\n# nftables DSCP bulk.slice');
      out(plan.nftablesSnippet);
    }
    if (plan.pfRules !== null) {
      out('\n# pf anchor rules');
      out(plan.pfRules);
    }
    return 0;
  }

  if (cmd === 'govern') {
    const route = detectDefaultRoute(process.platform === 'darwin' ? 'darwin' : 'linux');
    const dev = parseStringFlag(rest, '--dev') ?? route.iface ?? 'wlan0';
    const ifbDev = parseStringFlag(rest, '--ifb') ?? 'ifb-netcap';
    const gw = route.gateway ?? '192.168.0.1';
    const apply = rest.includes('--apply');
    const daemon = rest.includes('--daemon');
    const ticks = daemon ? Number.POSITIVE_INFINITY : parseIntFlag(rest, '--ticks', 1);
    const intervalMs = parseIntFlag(rest, '--interval-ms', 3_000);
    const stateFile = parseStringFlag(rest, '--state') ?? null;

    let govState: DualGovernorState | null = null;
    let prevBytes: ByteCounters = {
      tx: process.platform === 'linux' ? readLinuxTxBytes(dev) : 0,
      rx: process.platform === 'linux' ? readLinuxRxBytes(dev) : 0,
    };
    let prevAt = Math.round(performance.now());
    let done = 0;

    while (done < ticks) {
      if (done > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, intervalMs);
      }
      const now = Math.round(performance.now());
      const elapsed = Math.max(100, now - prevAt);
      const res = runLiveGovernTick(govState, prevBytes, elapsed, now as MonotonicMs, {
        dev,
        ifbDev,
        gateway: gw,
        reflector: '1.1.1.1',
        apply,
        stateFile,
      });
      govState = res.nextState;
      prevBytes = res.bytes;
      prevAt = Math.round(performance.now());
      done += 1;
      if (asJson) {
        out(JSON.stringify(res.tick));
      } else {
        const dad = res.tick.yieldToHouse ? ' [DAD-MODE]' : '';
        out(
          `[govern] up=${String(res.tick.step.rateKbps)}kbps dn=${String(res.tick.downStep.rateKbps)}kbps ` +
            `(${res.tick.step.congestion}/${res.tick.step.reason}${dad}) ` +
            `gw=${res.tick.gatewayRttMs.toFixed(1)}ms net=${res.tick.internetRttMs.toFixed(1)}ms ` +
            `tx=${String(res.tick.achievedUpKbps)}kbps rx=${String(res.tick.achievedDownKbps)}kbps ` +
            `applied=${String(res.tick.applied)}/${String(res.tick.downApplied)}`,
        );
      }
    }
    return 0;
  }

  if (cmd === 'watchdog') {
    const defaultState = join(homedir(), '.local', 'state', 'siso-airtime', 'state.json');
    const stateFile = parseStringFlag(rest, '--state') ?? defaultState;
    const netlogFile = parseStringFlag(rest, '--netlog') ?? null;
    const includeSystemd = !rest.includes('--no-systemd');
    const report = runFleetWatchdog({ stateFile, netlogFile, includeSystemd });
    if (asJson) {
      out(JSON.stringify(report, null, 2));
      return 0;
    }
    out(`Watchdog: ${report.status.toUpperCase()} | congestion=${report.congestion} | yieldToHouse=${String(report.yieldToHouse)}`);
    if (report.findings.length === 0) {
      out('  No runaway loops, failed units, or bulk Wi-Fi violations detected.');
    }
    for (const f of report.findings) {
      out(`  [${f.severity.toUpperCase()}] ${f.action} -> ${f.target} (${f.host}): ${f.reason}`);
    }
    return report.status === 'critical' ? 1 : 0;
  }

  if (cmd === 'mirror') {
    const remoteUrl = rest[0];
    if (remoteUrl === undefined || remoteUrl.startsWith('-')) {
      process.stderr.write('siso-air mirror: provide a git remote URL\n');
      return 2;
    }
    const defaultDir = join(homedir(), '.cache', 'siso-git-mirrors');
    const mirrorDir = parseStringFlag(rest, '--dir') ?? defaultDir;
    const cloneTo = parseStringFlag(rest, '--clone-to');
    const branch = parseStringFlag(rest, '--branch');
    const res = syncGitMirror(remoteUrl, mirrorDir, cloneTo, branch);
    if (asJson) {
      out(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    out(`Mirror ${res.mode}: ${res.mirrorDir} (ok=${String(res.ok)})${res.clonedTo !== null ? ` -> ${res.clonedTo}` : ''}`);
    return res.ok ? 0 : 1;
  }

  if (cmd === 'audit-netlog') {
    const file = rest[0];
    if (file === undefined || file.startsWith('-')) {
      process.stderr.write('siso-air audit-netlog: provide a netlog file path\n');
      return 2;
    }
    const lines = parseIntFlag(rest, '--lines', 2_880);
    const summary = auditNetlogFile(file, lines);
    if (asJson) {
      out(JSON.stringify(summary, null, 2));
      return 0;
    }
    out(`Samples: ${String(summary.totalSamples)} | bad: ${String(summary.badSamples)}`);
    out(`Gateway max RTT: p50=${String(summary.gatewaySummary.p50Ms)}ms p90=${String(summary.gatewaySummary.p90Ms)}ms p99=${String(summary.gatewaySummary.p99Ms)}ms`);
    out(`Internet max RTT: p50=${String(summary.internetSummary.p50Ms)}ms p90=${String(summary.internetSummary.p90Ms)}ms p99=${String(summary.internetSummary.p99Ms)}ms`);
    out(`Peak throughput: dn=${summary.maxDownMbps.toFixed(1)} Mbit/s | up=${summary.maxUpMbps.toFixed(1)} Mbit/s`);
    for (const p of summary.topProcesses) {
      out(`  - ${p.name}: ${String(p.hits)} hits (max ${p.maxMbps.toFixed(1)} Mbit/s)`);
    }
    return 0;
  }

  if (cmd === 'catalog') {
    const cat = parseStringFlag(rest, '--category') as ToolCategory | undefined;
    const items = filterCatalog(cat);
    if (asJson) {
      out(JSON.stringify(items, null, 2));
      return 0;
    }
    for (const item of items) {
      out(`${item.repo} (★${String(item.stars)}) [${item.category} | ${item.status}]: ${item.summary}`);
    }
    return 0;
  }

  process.stderr.write(`siso-air: unknown command "${cmd}"\n`);
  usage();
  return 2;
}

const entryArg = process.argv[1];
if (entryArg !== undefined && import.meta.url === pathToFileURL(realpathSync(entryArg)).href) {
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
  });
  try {
    process.exitCode = await runAirCli(process.argv.slice(2));
  } catch (err: unknown) {
    process.stderr.write(`siso-air: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
