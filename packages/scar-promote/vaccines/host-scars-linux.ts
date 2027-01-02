// Portable Linux production host scar vaccines distilled from real multi-service production audits.
// Every vaccine carries a mandatory brokenFixture + fixedFixture verified by runVaccineSuite().
import type { ScarVaccine } from './vaccine.ts';

export interface CgroupSliceSample {
  readonly name: string;
  readonly memoryMaxBytes: number | null;
  readonly memoryCurrentBytes: number;
}

export interface LinuxPgRuntimeSample {
  readonly archiveMode: string;
  readonly expectedArchiveMode: string;
  readonly maxConnections: number;
  readonly minMaxConnections: number;
  readonly sharedBuffersMb: number;
  readonly minSharedBuffersMb: number;
  readonly activeAndIdleConnections: number;
  readonly archiverFailedCount: number;
  readonly lastBackupAgeHours: number;
  readonly lastRestoreDrillAgeDays: number;
  readonly deadmanConfigured: boolean;
}

export interface LinuxSocketListenerSample {
  readonly address: string;
  readonly port: number;
  readonly process: string;
}

export interface LinuxEdgeEndpointSample {
  readonly hostname: string;
  readonly status: number;
  readonly certDaysRemaining: number;
  readonly hasHsts: boolean;
  readonly hasNosniff: boolean;
  readonly hasReferrerPolicy: boolean;
  readonly hasCsp: boolean;
  readonly requireCsp: boolean;
}

export interface LinuxProdHostState {
  readonly hostRamBytes: number;
  readonly diskUsedPct: number;
  readonly swapUsedPct: number;
  readonly oomKills7d: number;
  readonly idleBrowserRssBytes: number;
  readonly slices: readonly CgroupSliceSample[];
  readonly failedSystemUnits: readonly string[];
  readonly failedUserUnits: readonly string[];
  readonly releaseDirCount: number;
  readonly maxReleaseDirs: number;
  readonly exitedContainerCount: number;
  readonly maxExitedContainers: number;
  readonly staleCaddyBackupCount: number;
  readonly pg: LinuxPgRuntimeSample;
  readonly ufwActive: boolean;
  readonly sshPasswordAuth: boolean;
  readonly sshPortRateLimited: boolean;
  readonly publicPorts: readonly number[];
  readonly listeners: readonly LinuxSocketListenerSample[];
  readonly maxIdenticalWarnLines24h: number;
  readonly hasIntentional401Probe: boolean;
  readonly deadUpstreamErrorUnits: readonly string[];
  readonly edgeEndpoints: readonly LinuxEdgeEndpointSample[];
}

const GIB = 1024 ** 3;

export const DEFAULT_HEALTHY_LINUX_PROD_STATE: LinuxProdHostState = {
  hostRamBytes: 16 * GIB,
  diskUsedPct: 42,
  swapUsedPct: 1,
  oomKills7d: 0,
  idleBrowserRssBytes: GIB,
  slices: [
    { name: 'app-live.slice', memoryMaxBytes: 10 * GIB, memoryCurrentBytes: 3 * GIB },
    { name: 'app-umbrella.slice', memoryMaxBytes: 12 * GIB, memoryCurrentBytes: 3.5 * GIB },
  ],
  failedSystemUnits: [],
  failedUserUnits: [],
  releaseDirCount: 5,
  maxReleaseDirs: 10,
  exitedContainerCount: 0,
  maxExitedContainers: 5,
  staleCaddyBackupCount: 0,
  pg: {
    archiveMode: 'on',
    expectedArchiveMode: 'on',
    maxConnections: 400,
    minMaxConnections: 200,
    sharedBuffersMb: 1024,
    minSharedBuffersMb: 512,
    activeAndIdleConnections: 32,
    archiverFailedCount: 0,
    lastBackupAgeHours: 8,
    lastRestoreDrillAgeDays: 3,
    deadmanConfigured: true,
  },
  ufwActive: true,
  sshPasswordAuth: false,
  sshPortRateLimited: true,
  publicPorts: [22, 80, 443],
  listeners: [
    { address: '0.0.0.0', port: 443, process: 'caddy' },
    { address: '127.0.0.1', port: 5432, process: 'postgres' },
    { address: '127.0.0.1', port: 18081, process: 'media-api' },
    { address: '::1', port: 5900, process: 'vnc' },
  ],
  maxIdenticalWarnLines24h: 12,
  hasIntentional401Probe: false,
  deadUpstreamErrorUnits: [],
  edgeEndpoints: [
    {
      hostname: 'app.example.com',
      status: 200,
      certDaysRemaining: 62,
      hasHsts: true,
      hasNosniff: true,
      hasReferrerPolicy: true,
      hasCsp: true,
      requireCsp: true,
    },
  ],
};

function isWildcardBind(address: string): boolean {
  const norm = address.trim().toLowerCase();
  return norm === '0.0.0.0' || norm === '*' || norm === '::' || norm === '[::]' || norm === ':::';
}

export const LINUX_PROD_HOST_VACCINES: readonly ScarVaccine<LinuxProdHostState>[] = [
  {
    id: 'VAC-LINUX-CGROUP-HEADROOM',
    scarOrigin: 'SCAR-046',
    invariant: 'cgroup MemoryMax <= 0.85 * HostRAM, zero 7d OOM kills, disk < 80%, swap < 80%, idle browser RSS <= 25% HostRAM',
    brokenFixture: {
      ...DEFAULT_HEALTHY_LINUX_PROD_STATE,
      hostRamBytes: Math.round(7.6 * GIB),
      oomKills7d: 25,
      idleBrowserRssBytes: Math.round(2.01 * GIB),
      slices: [{ name: 'app-umbrella.slice', memoryMaxBytes: Math.round(7.2 * GIB), memoryCurrentBytes: Math.round(3.1 * GIB) }],
    },
    fixedFixture: DEFAULT_HEALTHY_LINUX_PROD_STATE,
    check: (s) => {
      if (s.oomKills7d > 0) return { ok: false, detail: `kernel recorded ${s.oomKills7d} OOM kill(s) in last 7d` };
      if (s.diskUsedPct >= 80) return { ok: false, detail: `root disk usage ${s.diskUsedPct}% >= 80% ceiling` };
      if (s.swapUsedPct >= 80) return { ok: false, detail: `swap usage ${s.swapUsedPct}% >= 80% ceiling` };
      for (const sl of s.slices) {
        if (sl.memoryMaxBytes !== null && s.hostRamBytes > 0 && sl.memoryMaxBytes / s.hostRamBytes > 0.85) {
          const pct = Math.round((sl.memoryMaxBytes / s.hostRamBytes) * 100);
          return { ok: false, detail: `slice ${sl.name} MemoryMax (${pct}% of HostRAM) exceeds 85% headroom wall` };
        }
      }
      if (s.hostRamBytes > 0 && s.idleBrowserRssBytes / s.hostRamBytes > 0.25) {
        const pct = Math.round((s.idleBrowserRssBytes / s.hostRamBytes) * 100);
        return { ok: false, detail: `idle browser RSS (${pct}% of HostRAM) exceeds 25% ceiling` };
      }
      return { ok: true };
    },
  },
  {
    id: 'VAC-LINUX-PG-EFFECTIVE-DURABILITY',
    scarOrigin: 'SCAR-047',
    invariant: 'live PG SHOW archive_mode/max_connections/shared_buffers match spec, backups <= 36h, restore drill <= 14d, deadman configured',
    brokenFixture: {
      ...DEFAULT_HEALTHY_LINUX_PROD_STATE,
      pg: {
        ...DEFAULT_HEALTHY_LINUX_PROD_STATE.pg,
        archiveMode: 'off',
        maxConnections: 100,
        sharedBuffersMb: 128,
        activeAndIdleConnections: 37,
        deadmanConfigured: false,
      },
    },
    fixedFixture: DEFAULT_HEALTHY_LINUX_PROD_STATE,
    check: (s) => {
      const p = s.pg;
      if (p.archiveMode !== p.expectedArchiveMode) {
        return { ok: false, detail: `effective PG archive_mode=${p.archiveMode} differs from declared ${p.expectedArchiveMode}` };
      }
      if (p.maxConnections < p.minMaxConnections) {
        return { ok: false, detail: `effective PG max_connections=${p.maxConnections} < declared ${p.minMaxConnections}` };
      }
      if (p.sharedBuffersMb < p.minSharedBuffersMb) {
        return { ok: false, detail: `effective PG shared_buffers=${p.sharedBuffersMb}MB < declared ${p.minSharedBuffersMb}MB` };
      }
      if (p.archiverFailedCount > 0) {
        return { ok: false, detail: `pg_stat_archiver.failed_count=${p.archiverFailedCount}` };
      }
      if (p.maxConnections > 0 && p.activeAndIdleConnections / p.maxConnections > 0.3) {
        const pct = Math.round((p.activeAndIdleConnections / p.maxConnections) * 100);
        return { ok: false, detail: `idle PG connections (${pct}% of max_connections) exceed 30% ceiling` };
      }
      if (p.lastBackupAgeHours > 36) return { ok: false, detail: `backup age ${p.lastBackupAgeHours}h > 36h wall` };
      if (p.lastRestoreDrillAgeDays > 14) return { ok: false, detail: `restore drill age ${p.lastRestoreDrillAgeDays}d > 14d wall` };
      if (!p.deadmanConfigured) return { ok: false, detail: 'backup external deadman is not configured' };
      return { ok: true };
    },
  },
  {
    id: 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS',
    scarOrigin: 'SCAR-048',
    invariant: 'UFW active, SSH key-only + rate-limited, and non-public sockets bind loopback rather than wildcard 0.0.0.0/[::]',
    brokenFixture: {
      ...DEFAULT_HEALTHY_LINUX_PROD_STATE,
      sshPortRateLimited: false,
      listeners: [
        ...DEFAULT_HEALTHY_LINUX_PROD_STATE.listeners,
        { address: '::', port: 5900, process: 'x11vnc' },
        { address: '0.0.0.0', port: 18081, process: 'media-api' },
      ],
    },
    fixedFixture: DEFAULT_HEALTHY_LINUX_PROD_STATE,
    check: (s) => {
      if (!s.ufwActive) return { ok: false, detail: 'host firewall (UFW) is inactive' };
      if (s.sshPasswordAuth) return { ok: false, detail: 'sshd allows PasswordAuthentication' };
      if (!s.sshPortRateLimited) return { ok: false, detail: 'SSH port lacks UFW LIMIT rate-limiting' };
      const allowed = new Set(s.publicPorts);
      const exposed = s.listeners.filter((l) => isWildcardBind(l.address) && !allowed.has(l.port));
      if (exposed.length > 0) {
        const summary = exposed.map((l) => `${l.process}@${l.address}:${l.port}`).join(', ');
        return { ok: false, detail: `undeclared wildcard listener(s) bypass loopback-first wall: ${summary}` };
      }
      return { ok: true };
    },
  },
  {
    id: 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE',
    scarOrigin: 'SCAR-049',
    invariant: 'no unit emits >500 identical warn/error lines/24h, no deliberate expect:401 liveness probes, no dead-upstream polling loops',
    brokenFixture: {
      ...DEFAULT_HEALTHY_LINUX_PROD_STATE,
      maxIdenticalWarnLines24h: 1461,
      hasIntentional401Probe: true,
      deadUpstreamErrorUnits: ['door-watch.service'],
    },
    fixedFixture: DEFAULT_HEALTHY_LINUX_PROD_STATE,
    check: (state) => {
      if (state.hasIntentional401Probe) return { ok: false, detail: 'intentional unauthenticated expect:401 liveness probe floods auth logs' };
      if (state.maxIdenticalWarnLines24h > 500) {
        return { ok: false, detail: `unit emitted ${state.maxIdenticalWarnLines24h} identical warn/error lines in 24h (>500 wall)` };
      }
      if (state.deadUpstreamErrorUnits.length > 0) {
        return { ok: false, detail: `dead-upstream polling noise in: ${state.deadUpstreamErrorUnits.join(', ')}` };
      }
      return { ok: true };
    },
  },
  {
    id: 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE',
    scarOrigin: 'SCAR-050',
    invariant: 'zero failed system/user units, release dirs <= cap, exited containers <= cap, zero stale Caddyfile.bak files',
    brokenFixture: {
      ...DEFAULT_HEALTHY_LINUX_PROD_STATE,
      failedUserUnits: ['hub-sync.service', 'dev-restore.service'],
      releaseDirCount: 47,
      exitedContainerCount: 31,
      staleCaddyBackupCount: 30,
    },
    fixedFixture: DEFAULT_HEALTHY_LINUX_PROD_STATE,
    check: (s) => {
      if (s.failedSystemUnits.length > 0) return { ok: false, detail: `failed system unit(s): ${s.failedSystemUnits.join(', ')}` };
      if (s.failedUserUnits.length > 0) return { ok: false, detail: `failed user unit(s): ${s.failedUserUnits.join(', ')}` };
      if (s.releaseDirCount > s.maxReleaseDirs) {
        return { ok: false, detail: `release dir count ${s.releaseDirCount} exceeds retention cap ${s.maxReleaseDirs}` };
      }
      if (s.exitedContainerCount > s.maxExitedContainers) {
        return { ok: false, detail: `exited container count ${s.exitedContainerCount} exceeds cap ${s.maxExitedContainers}` };
      }
      if (s.staleCaddyBackupCount > 0) {
        return { ok: false, detail: `${s.staleCaddyBackupCount} stale Caddyfile.bak* file(s) in /etc/caddy` };
      }
      return { ok: true };
    },
  },
  {
    id: 'VAC-LINUX-EDGE-TLS-HEADERS',
    scarOrigin: 'SCAR-051',
    invariant: 'public HTTPS domains carry >=30d TLS cert runway, no 5xx, HSTS, nosniff, Referrer-Policy, and declared CSP',
    brokenFixture: {
      ...DEFAULT_HEALTHY_LINUX_PROD_STATE,
      edgeEndpoints: [
        {
          hostname: 'portal.example.com',
          status: 200,
          certDaysRemaining: 54,
          hasHsts: false,
          hasNosniff: false,
          hasReferrerPolicy: false,
          hasCsp: false,
          requireCsp: false,
        },
      ],
    },
    fixedFixture: DEFAULT_HEALTHY_LINUX_PROD_STATE,
    check: (s) => {
      for (const e of s.edgeEndpoints) {
        if (e.status >= 500 || e.status === 0) return { ok: false, detail: `${e.hostname} returned HTTP ${e.status}` };
        if (e.certDaysRemaining < 30) return { ok: false, detail: `${e.hostname} TLS cert expires in ${e.certDaysRemaining}d (<30d)` };
        const missing: string[] = [];
        if (!e.hasHsts) missing.push('HSTS');
        if (!e.hasNosniff) missing.push('nosniff');
        if (!e.hasReferrerPolicy) missing.push('Referrer-Policy');
        if (e.requireCsp && !e.hasCsp) missing.push('CSP');
        if (missing.length > 0) return { ok: false, detail: `${e.hostname} missing security headers: ${missing.join(', ')}` };
      }
      return { ok: true };
    },
  },
];
