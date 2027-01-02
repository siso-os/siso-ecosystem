// Pure 6-layer deterministic evaluator, receipt builder, diff engine, and RAG terminal formatter for Audit OS.
// Zero I/O, zero ambient clocks (nowMs passed explicitly), strict redaction applied to every output.
import { sha256 } from '../contract/contract.api.ts';
import { redactAuditText, redactEdgeSnapshot, redactHostSnapshot } from './audit-live-redact.ts';
import {
  LIVE_AUDIT_SCHEMA,
  type AuditFinding, type AuditLayer, type EdgeAuditResult, type EdgeProbeSnapshot, type EdgeTargetSpec,
  type HostAuditResult, type HostProbeSnapshot, type HostTargetSpec, type LayerSummary, type LiveAuditDiff,
  type LiveAuditManifest, type LiveAuditReceipt, type RagStatus,
} from './audit-live-types.ts';

const LAYER_NAMES: Readonly<Record<AuditLayer, string>> = {
  1: 'Host / Cgroup / OOM',
  2: 'Units / Timers / Retention',
  3: 'Effective Runtime Durability',
  4: 'Security & Walls',
  5: 'Edge / TLS / Headers',
  6: 'Log Anomaly & Noise',
};

function isWildcardAddress(address: string): boolean {
  const norm = address.trim().toLowerCase();
  return norm === '0.0.0.0' || norm === '*' || norm === '::' || norm === '[::]' || norm === ':::';
}

function statusFromCounts(failCount: number, warnCount: number): RagStatus {
  if (failCount > 0) return 'RED';
  if (warnCount > 0) return 'AMBER';
  return 'GREEN';
}

function makeFinding(
  target: string,
  layer: AuditLayer,
  severity: 'fail' | 'warn',
  code: string,
  detail: string,
): AuditFinding {
  const safeDetail = redactAuditText(detail);
  return {
    id: `${target}:L${layer}:${code}`,
    target,
    layer,
    severity,
    code,
    detail: safeDetail,
  };
}

function evalLayer1Host(spec: HostTargetSpec, snap: HostProbeSnapshot): AuditFinding[] {
  const out: AuditFinding[] = [];
  const diskFail = spec.diskFailPct ?? 80;
  const diskWarn = spec.diskWarnPct ?? 65;
  const swapFail = spec.swapFailPct ?? 80;
  const maxCgroupRatio = spec.maxCgroupRamRatio ?? 0.85;
  const maxBrowserRatio = spec.maxIdleBrowserRamRatio ?? 0.25;

  if (snap.diskUsedPct >= diskFail) {
    out.push(makeFinding(spec.name, 1, 'fail', 'DISK_CRITICAL', `root disk ${snap.diskUsedPct}% >= ${diskFail}% wall`));
  } else if (snap.diskUsedPct >= diskWarn) {
    out.push(makeFinding(spec.name, 1, 'warn', 'DISK_HIGH', `root disk ${snap.diskUsedPct}% >= ${diskWarn}% warn threshold`));
  }
  if (snap.swapUsedPct >= swapFail) {
    out.push(makeFinding(spec.name, 1, 'fail', 'SWAP_CRITICAL', `swap ${snap.swapUsedPct}% >= ${swapFail}% wall`));
  }
  if (snap.oomKills7d > 0) {
    out.push(makeFinding(spec.name, 1, 'fail', 'OOM_KILLS_7D', `${snap.oomKills7d} kernel/cgroup OOM kill(s) in last 7d`));
  } else if (snap.oomKills14d > 0) {
    out.push(makeFinding(spec.name, 1, 'warn', 'OOM_KILLS_14D', `${snap.oomKills14d} kernel/cgroup OOM kill(s) in last 14d`));
  }
  if (snap.hostRamBytes > 0) {
    for (const sl of snap.slices) {
      if (sl.memoryMaxBytes !== null && sl.memoryMaxBytes > 0) {
        const ratio = sl.memoryMaxBytes / snap.hostRamBytes;
        if (ratio > maxCgroupRatio) {
          const pct = Math.round(ratio * 100);
          const capPct = Math.round(maxCgroupRatio * 100);
          out.push(makeFinding(
            spec.name, 1, ratio > 0.95 ? 'fail' : 'warn', `CGROUP_OVERCOMMIT:${sl.name}`,
            `slice ${sl.name} MemoryMax is ${pct}% of HostRAM (> ${capPct}% headroom wall)`,
          ));
        }
      }
    }
    const browserRatio = snap.idleBrowserRssBytes / snap.hostRamBytes;
    if (browserRatio > maxBrowserRatio) {
      const pct = Math.round(browserRatio * 100);
      const gib = (snap.idleBrowserRssBytes / 1024 ** 3).toFixed(2);
      out.push(makeFinding(
        spec.name, 1, 'warn', 'IDLE_BROWSER_RSS_HIGH',
        `${snap.idleBrowserProcCount} browser proc(s) holding ${gib} GiB (${pct}% of HostRAM > ${Math.round(maxBrowserRatio * 100)}%)`,
      ));
    }
  }
  if (snap.zombieCount > 0) {
    out.push(makeFinding(spec.name, 1, 'warn', 'ZOMBIE_PROCS', `${snap.zombieCount} zombie process(es) detected`));
  }
  return out;
}

function evalLayer2Units(spec: HostTargetSpec, snap: HostProbeSnapshot): AuditFinding[] {
  const out: AuditFinding[] = [];
  for (const unit of snap.failedSystemUnits) {
    out.push(makeFinding(spec.name, 2, 'fail', `FAILED_SYSTEM_UNIT:${unit}`, `failed system unit: ${unit}`));
  }
  for (const unit of snap.failedUserUnits) {
    out.push(makeFinding(spec.name, 2, 'fail', `FAILED_USER_UNIT:${unit}`, `failed user unit: ${unit}`));
  }
  const timerMap = new Map(snap.timers.map((t) => [t.name, t]));
  for (const tp of spec.timers ?? []) {
    const reading = timerMap.get(tp.name);
    if (!reading) {
      out.push(makeFinding(spec.name, 2, 'warn', `TIMER_MISSING:${tp.name}`, `expected timer ${tp.name} not found`));
      continue;
    }
    if (reading.result === 'failed' || reading.activeState === 'failed') {
      out.push(makeFinding(spec.name, 2, 'fail', `TIMER_FAILED:${tp.name}`, `timer/service ${tp.name} failed (${reading.result})`));
    } else if (tp.maxStaleHours !== undefined && reading.ageHours !== null && reading.ageHours > tp.maxStaleHours) {
      out.push(makeFinding(
        spec.name, 2, 'fail', `TIMER_STALE:${tp.name}`,
        `timer ${tp.name} last ran ${reading.ageHours.toFixed(1)}h ago (> ${tp.maxStaleHours}h wall)`,
      ));
    }
  }
  for (const rd of spec.releaseDirs ?? []) {
    const count = snap.releaseDirCounts[rd.path];
    const maxCount = rd.maxCount ?? 10;
    if (count !== undefined && count > maxCount) {
      out.push(makeFinding(
        spec.name, 2, 'warn', `RELEASE_DIR_BLOAT:${rd.path}`,
        `${rd.path} holds ${count} release dirs (> ${maxCount} retention cap)`,
      ));
    }
  }
  const maxExited = spec.maxExitedContainers ?? 5;
  if (snap.exitedContainers !== null && snap.exitedContainers > maxExited) {
    out.push(makeFinding(
      spec.name, 2, 'warn', 'EXITED_CONTAINERS_HIGH',
      `${snap.exitedContainers} exited Docker container(s) (> ${maxExited} cap)`,
    ));
  }
  if (snap.staleCaddyBackupCount !== null && snap.staleCaddyBackupCount > 0) {
    out.push(makeFinding(
      spec.name, 2, 'warn', 'STALE_CADDYFILE_BAK',
      `${snap.staleCaddyBackupCount} stale Caddyfile.bak* file(s) in ${spec.caddyDir ?? '/etc/caddy'}`,
    ));
  }
  return out;
}

function evalLayer3Durability(spec: HostTargetSpec, snap: HostProbeSnapshot): AuditFinding[] {
  const out: AuditFinding[] = [];
  if (spec.pg) {
    const pg = snap.pg;
    if (!pg || !pg.ok) {
      out.push(makeFinding(spec.name, 3, 'fail', 'PG_PROBE_FAILED', `PG runtime probe failed: ${pg?.error ?? 'no response'}`));
    } else {
      if (spec.pg.expectArchiveMode && pg.archiveMode !== spec.pg.expectArchiveMode) {
        out.push(makeFinding(
          spec.name, 3, 'fail', 'PG_PITR_DRIFT',
          `live PG archive_mode=${String(pg.archiveMode)} differs from declared ${spec.pg.expectArchiveMode} (check drop-in overrides)`,
        ));
      }
      if (spec.pg.minMaxConnections !== undefined && (pg.maxConnections ?? 0) < spec.pg.minMaxConnections) {
        out.push(makeFinding(
          spec.name, 3, 'warn', 'PG_MAX_CONN_LOW',
          `live PG max_connections=${String(pg.maxConnections)} < declared ${spec.pg.minMaxConnections}`,
        ));
      }
      if (spec.pg.minSharedBuffersMb !== undefined && (pg.sharedBuffersMb ?? 0) < spec.pg.minSharedBuffersMb) {
        out.push(makeFinding(
          spec.name, 3, 'warn', 'PG_SHARED_BUFFERS_LOW',
          `live PG shared_buffers=${String(pg.sharedBuffersMb)}MB < declared ${spec.pg.minSharedBuffersMb}MB`,
        ));
      }
      if (pg.archiverFailedCount !== null && pg.archiverFailedCount > 0) {
        out.push(makeFinding(spec.name, 3, 'fail', 'PG_ARCHIVER_FAILED', `pg_stat_archiver.failed_count=${pg.archiverFailedCount}`));
      }
      const maxIdleRatio = spec.pg.maxIdleConnRatio ?? 0.3;
      if (pg.maxConnections && pg.maxConnections > 0 && pg.idleConnections !== null) {
        const totalConns = (pg.activeConnections ?? 0) + pg.idleConnections;
        const ratio = totalConns / pg.maxConnections;
        if (ratio > maxIdleRatio) {
          out.push(makeFinding(
            spec.name, 3, 'warn', 'PG_CONN_PRESSURE',
            `PG connections ${totalConns}/${pg.maxConnections} (${Math.round(ratio * 100)}% > ${Math.round(maxIdleRatio * 100)}% idle ceiling)`,
          ));
        }
      }
    }
  }
  if (spec.backups) {
    const b = snap.backups;
    const maxBackupH = spec.backups.maxBackupAgeHours ?? 36;
    const maxDrillD = spec.backups.maxRestoreDrillDays ?? 14;
    if (spec.backups.backupUnit) {
      if (!b || b.backupAgeHours === null) {
        out.push(makeFinding(spec.name, 3, 'fail', 'BACKUP_AGE_UNKNOWN', `cannot verify last backup age for ${spec.backups.backupUnit}`));
      } else if (b.backupResult === 'failed' || b.backupAgeHours > maxBackupH) {
        out.push(makeFinding(
          spec.name, 3, 'fail', 'BACKUP_STALE_OR_FAILED',
          `backup ${spec.backups.backupUnit} age=${b.backupAgeHours.toFixed(1)}h result=${String(b.backupResult)} (> ${maxBackupH}h wall)`,
        ));
      }
    }
    if (spec.backups.restoreDrillUnit) {
      if (!b || b.restoreDrillAgeDays === null) {
        out.push(makeFinding(spec.name, 3, 'warn', 'RESTORE_DRILL_MISSING', `no restore-drill receipt found for ${spec.backups.restoreDrillUnit}`));
      } else if (b.restoreDrillResult === 'failed' || b.restoreDrillAgeDays > maxDrillD) {
        out.push(makeFinding(
          spec.name, 3, 'fail', 'RESTORE_DRILL_STALE_OR_FAILED',
          `restore drill ${spec.backups.restoreDrillUnit} age=${b.restoreDrillAgeDays.toFixed(1)}d result=${String(b.restoreDrillResult)}`,
        ));
      }
    }
    if (spec.backups.requireDeadman) {
      if (!b || b.deadmanStatus === 'not_configured') {
        out.push(makeFinding(spec.name, 3, 'fail', 'BACKUP_DEADMAN_UNCONFIGURED', 'backup/doctor logs report deadman is not configured'));
      }
    }
  }
  return out;
}

function evalLayer4Security(spec: HostTargetSpec, snap: HostProbeSnapshot): AuditFinding[] {
  const out: AuditFinding[] = [];
  const sec = snap.security;
  if (!spec.security || !sec) return out;
  if (spec.security.requireUfw !== false && sec.ufwActive === false) {
    out.push(makeFinding(spec.name, 4, 'fail', 'UFW_INACTIVE', 'UFW firewall is inactive'));
  }
  if (sec.sshPasswordAuth === true) {
    out.push(makeFinding(spec.name, 4, 'fail', 'SSH_PASSWORD_AUTH', 'sshd PasswordAuthentication is enabled'));
  }
  if (sec.sshPermitRootLogin === 'yes') {
    out.push(makeFinding(spec.name, 4, 'fail', 'SSH_ROOT_PASSWORD', 'sshd PermitRootLogin is yes'));
  }
  if (spec.security.requireSshLimit && sec.sshRateLimited === false) {
    out.push(makeFinding(spec.name, 4, 'warn', 'SSH_NO_UFW_LIMIT', 'UFW 22/tcp uses ALLOW instead of LIMIT rate-limiting'));
  }
  const publicPorts = new Set(spec.security.publicPorts ?? [22, 80, 443]);
  const wildcard = sec.listeners.filter((l) => isWildcardAddress(l.address) && !publicPorts.has(l.port));
  if (wildcard.length > 0) {
    const desc = wildcard.slice(0, 8).map((l) => `${l.process || 'proc'}(${l.address}:${l.port})`).join(', ');
    out.push(makeFinding(
      spec.name, 4, 'warn', 'WILDCARD_SOCKET_BIND',
      `${wildcard.length} non-public listener(s) bind wildcard instead of loopback: ${desc}`,
    ));
  }
  for (const lf of spec.security.lockFiles ?? []) {
    if (sec.lockFiles[lf] === false) {
      out.push(makeFinding(spec.name, 4, 'warn', `LOCK_FILE_MISSING:${lf}`, `release wall lock file missing: ${lf}`));
    }
  }
  if (sec.envDistDrift === true) {
    out.push(makeFinding(spec.name, 4, 'fail', 'ENV_DIST_DRIFT', 'prod env enables a flag/route that the running bundle ignores'));
  }
  return out;
}

function evalLayer6Logs(spec: HostTargetSpec, snap: HostProbeSnapshot): AuditFinding[] {
  const out: AuditFinding[] = [];
  const logs = snap.logs;
  if (!logs) return out;
  const threshold = spec.logs?.noiseThreshold24h ?? 500;
  for (const entry of logs.topRepeatedLines24h) {
    if (entry.count > threshold) {
      out.push(makeFinding(
        spec.name, 6, 'warn', `LOG_NOISE_FLOOD:${entry.source}`,
        `${entry.source} emitted ${entry.count} identical warn/error lines in 24h (> ${threshold}): ${entry.sample}`,
      ));
    }
  }
  for (const cfg of logs.intentional401Configs) {
    out.push(makeFinding(
      spec.name, 6, 'warn', `INTENTIONAL_401_PROBE:${cfg}`,
      `deliberate expect:401 liveness probe detected in ${cfg} (creates auth error log noise)`,
    ));
  }
  for (const dead of logs.deadUpstreamHits) {
    out.push(makeFinding(
      spec.name, 6, 'warn', `DEAD_UPSTREAM_POLL:${dead.source}`,
      `${dead.source} logged ${dead.count} dead-upstream error(s) in 24h: ${dead.sample}`,
    ));
  }
  for (const hit of logs.stockHits) {
    out.push(makeFinding(
      spec.name, 6, 'fail', `STOCK_DEPLETED:${hit.unit}`,
      `${hit.label}: matched "${hit.matchedPattern}" — ${hit.sample}`,
    ));
  }
  return out;
}

function evalLayer5Edge(spec: EdgeTargetSpec, snap: EdgeProbeSnapshot): EdgeAuditResult {
  const findings: AuditFinding[] = [];
  const warnDays = spec.certWarnDays ?? 30;
  const failDays = spec.certFailDays ?? 14;

  if (!snap.dnsResolved) {
    findings.push(makeFinding(spec.hostname, 5, 'fail', 'DNS_UNRESOLVED', `DoH DNS failed: ${snap.dnsError ?? 'NXDOMAIN'}`));
  }
  if (!snap.tlsOk || snap.certDaysRemaining === null) {
    findings.push(makeFinding(spec.hostname, 5, 'fail', 'TLS_PROBE_FAILED', `TLS probe failed: ${snap.tlsError ?? 'no cert'}`));
  } else if (snap.certDaysRemaining < failDays) {
    findings.push(makeFinding(
      spec.hostname, 5, 'fail', 'CERT_EXPIRY_CRITICAL',
      `TLS cert expires in ${snap.certDaysRemaining}d (< ${failDays}d critical wall)`,
    ));
  } else if (snap.certDaysRemaining < warnDays) {
    findings.push(makeFinding(
      spec.hostname, 5, 'warn', 'CERT_EXPIRY_SOON',
      `TLS cert expires in ${snap.certDaysRemaining}d (< ${warnDays}d warn wall)`,
    ));
  }

  if (!spec.tlsOnly) {
    if (snap.httpStatus === null || snap.httpError) {
      findings.push(makeFinding(spec.hostname, 5, 'fail', 'HTTP_UNREACHABLE', `HTTPS request failed: ${snap.httpError ?? 'no response'}`));
    } else {
      if (snap.httpStatus >= 500) {
        findings.push(makeFinding(spec.hostname, 5, 'fail', 'HTTP_5XX', `endpoint returned HTTP ${snap.httpStatus}`));
      } else if (spec.expectedStatus !== undefined && snap.httpStatus !== spec.expectedStatus) {
        findings.push(makeFinding(
          spec.hostname, 5, 'fail', 'HTTP_STATUS_MISMATCH',
          `expected HTTP ${spec.expectedStatus}, got ${snap.httpStatus}`,
        ));
      }
      if (spec.expectedRedirectIncludes && !(snap.location ?? '').includes(spec.expectedRedirectIncludes)) {
        findings.push(makeFinding(
          spec.hostname, 5, 'fail', 'REDIRECT_MISMATCH',
          `Location "${String(snap.location)}" does not include "${spec.expectedRedirectIncludes}"`,
        ));
      }
      const hsts = snap.headers['strict-transport-security'] ?? '';
      const missing: string[] = [];
      if (spec.requireHsts !== false && !hsts) missing.push('HSTS');
      if (spec.requireHstsIncludeSubDomains && hsts && !hsts.toLowerCase().includes('includesubdomains')) {
        findings.push(makeFinding(spec.hostname, 5, 'warn', 'HSTS_NO_SUBDOMAINS', 'HSTS header lacks includeSubDomains'));
      }
      if (spec.requireNosniff !== false && (snap.headers['x-content-type-options'] ?? '').toLowerCase() !== 'nosniff') {
        missing.push('nosniff');
      }
      if (spec.requireReferrerPolicy !== false && !(snap.headers['referrer-policy'] ?? '')) {
        missing.push('Referrer-Policy');
      }
      if (spec.requireCsp && !(snap.headers['content-security-policy'] ?? '')) {
        missing.push('CSP');
      }
      if (spec.requireFrameOptions && !(snap.headers['x-frame-options'] ?? '')) {
        missing.push('X-Frame-Options');
      }
      if (missing.length > 0) {
        findings.push(makeFinding(
          spec.hostname, 5, 'warn', 'MISSING_SECURITY_HEADERS',
          `missing security header(s): ${missing.join(', ')}`,
        ));
      }
    }
  }

  const failCount = findings.filter((f) => f.severity === 'fail').length;
  const warnCount = findings.filter((f) => f.severity === 'warn').length;
  return {
    hostname: spec.hostname,
    status: statusFromCounts(failCount, warnCount),
    httpStatus: snap.httpStatus,
    certDaysRemaining: snap.certDaysRemaining,
    latencyMs: snap.latencyMs,
    findings,
  };
}

export function evaluateLiveAudit(
  manifest: LiveAuditManifest,
  hostSnapshots: readonly HostProbeSnapshot[],
  edgeSnapshots: readonly EdgeProbeSnapshot[],
  nowMs: number,
): LiveAuditReceipt {
  const hostByName = new Map(hostSnapshots.map((s) => [s.name, redactHostSnapshot(s)]));
  const edgeByKey = new Map(edgeSnapshots.map((e) => [`${e.hostname}${e.path}`, redactEdgeSnapshot(e)]));

  const hosts: HostAuditResult[] = [];
  const unreachableHosts: string[] = [];
  const allFindings: AuditFinding[] = [];

  for (const spec of manifest.hosts) {
    const snap = hostByName.get(spec.name);
    if (!snap || !snap.reachable) {
      unreachableHosts.push(spec.name);
      const errFinding = makeFinding(
        spec.name, 1, 'fail', 'HOST_UNREACHABLE',
        `host unreachable (fail-closed): ${snap?.error ?? 'no snapshot'}`,
      );
      allFindings.push(errFinding);
      hosts.push({
        name: spec.name,
        reachable: false,
        status: 'RED',
        elapsedMs: snap?.elapsedMs ?? 0,
        layers: ([1, 2, 3, 4, 6] as const).map((layer) => ({
          layer,
          name: LAYER_NAMES[layer],
          status: layer === 1 ? 'RED' : 'AMBER',
          failCount: layer === 1 ? 1 : 0,
          warnCount: 0,
        })),
        findings: [errFinding],
        metrics: {
          diskUsedPct: 0,
          swapUsedPct: 0,
          oomKills7d: 0,
          oomKills14d: 0,
          failedSystemUnits: 0,
          failedUserUnits: 0,
          exitedContainers: null,
          pgArchiveMode: null,
        },
      });
      continue;
    }

    const hostFindings = [
      ...evalLayer1Host(spec, snap),
      ...evalLayer2Units(spec, snap),
      ...evalLayer3Durability(spec, snap),
      ...evalLayer4Security(spec, snap),
      ...evalLayer6Logs(spec, snap),
    ];
    allFindings.push(...hostFindings);
    const layers: LayerSummary[] = ([1, 2, 3, 4, 6] as const).map((layer) => {
      const lf = hostFindings.filter((f) => f.layer === layer);
      const failCount = lf.filter((f) => f.severity === 'fail').length;
      const warnCount = lf.filter((f) => f.severity === 'warn').length;
      return { layer, name: LAYER_NAMES[layer], status: statusFromCounts(failCount, warnCount), failCount, warnCount };
    });
    const hostFails = hostFindings.filter((f) => f.severity === 'fail').length;
    const hostWarns = hostFindings.filter((f) => f.severity === 'warn').length;
    hosts.push({
      name: spec.name,
      reachable: true,
      status: statusFromCounts(hostFails, hostWarns),
      elapsedMs: snap.elapsedMs,
      layers,
      findings: hostFindings,
      metrics: {
        diskUsedPct: snap.diskUsedPct,
        swapUsedPct: snap.swapUsedPct,
        oomKills7d: snap.oomKills7d,
        oomKills14d: snap.oomKills14d,
        failedSystemUnits: snap.failedSystemUnits.length,
        failedUserUnits: snap.failedUserUnits.length,
        exitedContainers: snap.exitedContainers,
        pgArchiveMode: snap.pg?.archiveMode ?? null,
      },
    });
  }

  const edge: EdgeAuditResult[] = [];
  for (const spec of manifest.edge) {
    const path = spec.path ?? '/';
    const snap = edgeByKey.get(`${spec.hostname}${path}`) ?? {
      hostname: spec.hostname,
      path,
      dnsResolved: false,
      dnsRecordCount: 0,
      dnsError: 'missing edge snapshot',
      tlsOk: false,
      certDaysRemaining: null,
      certIssuer: null,
      httpStatus: null,
      latencyMs: null,
      location: null,
      headers: {},
    };
    const res = evalLayer5Edge(spec, snap);
    edge.push(res);
    allFindings.push(...res.findings);
  }

  const failCount = allFindings.filter((f) => f.severity === 'fail').length;
  const warnCount = allFindings.filter((f) => f.severity === 'warn').length;
  const status: RagStatus = unreachableHosts.length > 0 ? 'RED' : statusFromCounts(failCount, warnCount);
  const body = {
    schema: LIVE_AUDIT_SCHEMA,
    estate: manifest.estate,
    auditedAt: new Date(nowMs).toISOString(),
    status,
    unreachableHosts,
    summary: { hostsChecked: hosts.length, edgeChecked: edge.length, failCount, warnCount },
    hosts,
    edge,
    findings: allFindings,
  };
  const digestSha256 = sha256(JSON.stringify(body));
  return { ...body, digestSha256 };
}

export function diffLiveAuditReceipts(prev: LiveAuditReceipt, curr: LiveAuditReceipt): LiveAuditDiff {
  const prevById = new Map(prev.findings.map((f) => [f.id, f]));
  const currById = new Map(curr.findings.map((f) => [f.id, f]));
  const newFailures: AuditFinding[] = [];
  const resolvedFailures: AuditFinding[] = [];
  const newWarnings: AuditFinding[] = [];
  const resolvedWarnings: AuditFinding[] = [];
  let unchangedCount = 0;

  for (const [id, f] of currById) {
    const before = prevById.get(id);
    if (!before || before.severity !== f.severity) {
      if (f.severity === 'fail') newFailures.push(f);
      else newWarnings.push(f);
    } else {
      unchangedCount += 1;
    }
  }
  for (const [id, f] of prevById) {
    const after = currById.get(id);
    if (!after || after.severity !== f.severity) {
      if (f.severity === 'fail') resolvedFailures.push(f);
      else resolvedWarnings.push(f);
    }
  }
  return {
    schema: 'siso.live-audit-diff/1',
    previousAuditedAt: prev.auditedAt,
    currentAuditedAt: curr.auditedAt,
    previousStatus: prev.status,
    currentStatus: curr.status,
    newFailures,
    resolvedFailures,
    newWarnings,
    resolvedWarnings,
    unchangedCount,
  };
}

export function formatLiveAuditTable(receipt: LiveAuditReceipt, diff?: LiveAuditDiff): string {
  const lines: string[] = [
    `AUDIT OS [${receipt.status}] estate=${receipt.estate} auditedAt=${receipt.auditedAt} digest=${receipt.digestSha256.slice(0, 12)}`,
    `Summary: hosts=${receipt.summary.hostsChecked} edge=${receipt.summary.edgeChecked} fail=${receipt.summary.failCount} warn=${receipt.summary.warnCount}`,
    '',
  ];
  if (receipt.hosts.length > 0) {
    lines.push('HOSTS:');
    lines.push('  Host                 Status  Disk   OOM7d  FailedU  Exited  PG-PITR  Elapsed');
    for (const h of receipt.hosts) {
      const failed = `${h.metrics.failedSystemUnits}s/${h.metrics.failedUserUnits}u`;
      const exited = h.metrics.exitedContainers === null ? '-' : String(h.metrics.exitedContainers);
      const pitr = h.metrics.pgArchiveMode ?? '-';
      lines.push(
        `  ${h.name.padEnd(20)} ${h.status.padEnd(6)}  ${`${h.metrics.diskUsedPct}%`.padEnd(5)}  `
          + `${String(h.metrics.oomKills7d).padEnd(5)}  ${failed.padEnd(7)}  ${exited.padEnd(6)}  ${pitr.padEnd(7)}  ${h.elapsedMs}ms`,
      );
    }
    lines.push('');
  }
  if (receipt.edge.length > 0) {
    lines.push('EDGE:');
    lines.push('  Hostname                       Status  HTTP  CertDays  Latency');
    for (const e of receipt.edge) {
      const http = e.httpStatus === null ? '-' : String(e.httpStatus);
      const cert = e.certDaysRemaining === null ? '-' : `${e.certDaysRemaining}d`;
      const lat = e.latencyMs === null ? '-' : `${e.latencyMs}ms`;
      lines.push(`  ${e.hostname.padEnd(30)} ${e.status.padEnd(6)}  ${http.padEnd(4)}  ${cert.padEnd(8)}  ${lat}`);
    }
    lines.push('');
  }
  if (receipt.findings.length > 0) {
    lines.push('FINDINGS:');
    for (const f of receipt.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] [L${f.layer}] ${f.target} ${f.code}: ${f.detail}`);
    }
  } else {
    lines.push('FINDINGS: none (all 6 layers GREEN)');
  }
  if (diff) {
    lines.push('');
    lines.push(
      `DIFF (${diff.previousStatus} -> ${diff.currentStatus}): `
        + `+${diff.newFailures.length} fail, -${diff.resolvedFailures.length} fail, `
        + `+${diff.newWarnings.length} warn, -${diff.resolvedWarnings.length} warn, ${diff.unchangedCount} unchanged`,
    );
  }
  return `${lines.join('\n')}\n`;
}
