// Pure deterministic Infrastructure Efficiency X-Ray & ROI Fix Queue engine.
// Evaluates Wi-Fi, GitHub API burn, disk headroom, zombie test leaks, runaway logs, CPU/RAM hogs,
// and failed daemons into one 0-100 efficiency score and ranked remediation queue.
import type { BufferbloatGrade, HostOs } from './types.core.ts';

export type InfraFindingCategory =
  | 'zombie_process'
  | 'failed_service'
  | 'runaway_log'
  | 'resource_hog'
  | 'disk_pressure'
  | 'github_quota'
  | 'wifi_shaper';

export type InfraSeverity = 'critical' | 'warn' | 'info';

export interface OrphanProcessLeak {
  readonly pid: number;
  readonly ppid: number;
  readonly kind: 'orphan_postgres' | 'hung_test_runner' | 'orphan_ffmpeg';
  readonly ageHours: number;
  readonly estDiskMb: number;
  readonly estChildProcs: number;
  readonly target: string;
}

export interface RunawayLogFile {
  readonly path: string;
  readonly sizeMb: number;
}

export interface ResourceHog {
  readonly pid: number;
  readonly name: string;
  readonly cpuPercent: number;
  readonly memPercent: number;
}

export interface InfraAuditInput {
  readonly host: string;
  readonly os: HostOs;
  readonly freeDiskGib: number;
  readonly diskFloorGib: number;
  readonly totalProcesses: number;
  readonly failedServices: readonly string[];
  readonly orphanLeaks: readonly OrphanProcessLeak[];
  readonly runawayLogs: readonly RunawayLogFile[];
  readonly resourceHogs: readonly ResourceHog[];
  readonly githubRestBurnPerHour: number | null;
  readonly githubRestLimit: number;
  readonly wifiGrade: BufferbloatGrade;
  readonly shaperIssues: readonly string[];
}

export interface InfraAuditFinding {
  readonly id: string;
  readonly category: InfraFindingCategory;
  readonly severity: InfraSeverity;
  readonly penalty: number;
  readonly title: string;
  readonly detail: string;
  readonly remediation: string;
}

export interface InfraAuditReport {
  readonly host: string;
  readonly os: HostOs;
  readonly score: number;
  readonly grade: BufferbloatGrade;
  readonly leakedProcesses: number;
  readonly reclaimableMb: number;
  readonly findings: readonly InfraAuditFinding[];
}

function scoreToGrade(score: number): BufferbloatGrade {
  if (score >= 95) return 'A+';
  if (score >= 85) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 45) return 'D';
  return 'F';
}

export function evaluateInfraAudit(input: InfraAuditInput): InfraAuditReport {
  const findings: InfraAuditFinding[] = [];
  let leakedProcesses = 0;
  let reclaimableMb = 0;

  if (input.orphanLeaks.length > 0) {
    let leakDisk = 0;
    for (const leak of input.orphanLeaks) {
      leakedProcesses += 1 + Math.max(0, leak.estChildProcs);
      leakDisk += Math.max(0, leak.estDiskMb);
    }
    reclaimableMb += leakDisk;
    const penalty = Math.min(25, input.orphanLeaks.length * 4);
    findings.push({
      id: 'orphan-test-leaks',
      category: 'zombie_process',
      severity: leakedProcesses >= 20 ? 'critical' : 'warn',
      penalty,
      title: `${String(input.orphanLeaks.length)} orphaned test leak(s) (~${String(leakedProcesses)} procs, ${String(Math.round(leakDisk))} MB)`,
      detail: input.orphanLeaks
        .slice(0, 4)
        .map((l) => `pid ${String(l.pid)} ${l.kind} (${l.ageHours.toFixed(1)}h, ${l.target})`)
        .join('; '),
      remediation: 'Run `siso-air reap --apply` to cleanly stop PPID=1 /tmp test postgres orphans and reclaim disk + PIDs.',
    });
  }

  if (input.failedServices.length > 0) {
    const penalty = Math.min(20, input.failedServices.length * 6);
    findings.push({
      id: 'failed-services',
      category: 'failed_service',
      severity: 'critical',
      penalty,
      title: `${String(input.failedServices.length)} failed background service(s)`,
      detail: input.failedServices.slice(0, 6).join(', '),
      remediation: 'Wrap recurring jobs with `siso-air guard <name> -- <cmd>` or disable retired timers.',
    });
  }

  for (const hog of input.resourceHogs) {
    if (hog.cpuPercent >= 80 || hog.memPercent >= 20) {
      findings.push({
        id: `hog-${String(hog.pid)}`,
        category: 'resource_hog',
        severity: hog.memPercent >= 25 || hog.cpuPercent >= 120 ? 'critical' : 'warn',
        penalty: hog.memPercent >= 25 ? 15 : 8,
        title: `Resource hog: ${hog.name} (pid ${String(hog.pid)}) at ${hog.cpuPercent.toFixed(0)}% CPU / ${hog.memPercent.toFixed(1)}% RAM`,
        detail: `Sustained single-daemon overhead degrades builds, backups, and agent responsiveness.`,
        remediation:
          hog.name === 'fseventsd'
            ? 'Exclude high-churn build/tmp dirs from Spotlight/FSEvents or stop leaking test churn; restart fseventsd if RSS > 25%.'
            : `Inspect pid ${String(hog.pid)} and bound concurrency or move to bulk slice / Background QoS.`,
      });
    }
  }

  if (input.freeDiskGib < input.diskFloorGib) {
    const deficit = Number((input.diskFloorGib - input.freeDiskGib).toFixed(1));
    findings.push({
      id: 'disk-below-floor',
      category: 'disk_pressure',
      severity: input.freeDiskGib < input.diskFloorGib * 0.75 ? 'critical' : 'warn',
      penalty: input.freeDiskGib < input.diskFloorGib * 0.75 ? 18 : 10,
      title: `Disk below floor: ${input.freeDiskGib.toFixed(1)} GiB free (floor ${input.diskFloorGib.toFixed(1)} GiB, -${String(deficit)} GiB)`,
      detail: 'Below-floor disks trigger CI pauses and APFS/btrfs write amplification.',
      remediation: 'Run `siso-disk doctor`, reap orphan /tmp test DBs, and archive cold caches/logs.',
    });
  }

  if (input.runawayLogs.length > 0) {
    let logMb = 0;
    for (const l of input.runawayLogs) logMb += l.sizeMb;
    reclaimableMb += logMb;
    findings.push({
      id: 'runaway-logs',
      category: 'runaway_log',
      severity: logMb >= 100 ? 'warn' : 'info',
      penalty: Math.min(10, Math.ceil(logMb / 30)),
      title: `${String(input.runawayLogs.length)} runaway log file(s) totaling ${String(Math.round(logMb))} MB`,
      detail: input.runawayLogs
        .slice(0, 4)
        .map((l) => `${l.path} (${String(Math.round(l.sizeMb))} MB)`)
        .join(', '),
      remediation: 'Rotate or truncate retired daemon logs and fix underlying retry loops.',
    });
  }

  if (input.githubRestBurnPerHour !== null && input.githubRestBurnPerHour > input.githubRestLimit * 0.5) {
    const over = input.githubRestBurnPerHour >= input.githubRestLimit * 0.8;
    findings.push({
      id: 'github-rest-burn',
      category: 'github_quota',
      severity: over ? 'critical' : 'warn',
      penalty: over ? 16 : 8,
      title: `High GitHub REST burn: ~${String(input.githubRestBurnPerHour)}/hr (limit ${String(input.githubRestLimit)}/hr)`,
      detail: 'High uncached REST burn starves T3 PR checks and agent workflows.',
      remediation: 'Route recurring GET polls through `siso-air gh-get <endpoint>` (ETag HTTP 304 = 0 quota).',
    });
  }

  if (input.shaperIssues.length > 0 || input.wifiGrade === 'D' || input.wifiGrade === 'F') {
    findings.push({
      id: 'wifi-shaper',
      category: 'wifi_shaper',
      severity: input.wifiGrade === 'F' ? 'critical' : 'warn',
      penalty: input.wifiGrade === 'F' ? 20 : 8,
      title: `Wi-Fi / shaper issue (Grade ${input.wifiGrade})`,
      detail: input.shaperIssues.length > 0 ? input.shaperIssues.join('; ') : `Bufferbloat grade ${input.wifiGrade}`,
      remediation: 'Run `siso-air setup` and `siso-air bench` to restore Grade A/A+ responsiveness.',
    });
  }

  const sorted = findings.toSorted((a, b) => b.penalty - a.penalty);
  let totalPenalty = 0;
  for (const f of sorted) totalPenalty += f.penalty;
  const score = Math.max(0, 100 - totalPenalty);

  return {
    host: input.host,
    os: input.os,
    score,
    grade: scoreToGrade(score),
    leakedProcesses,
    reclaimableMb: Math.round(reclaimableMb),
    findings: sorted,
  };
}
