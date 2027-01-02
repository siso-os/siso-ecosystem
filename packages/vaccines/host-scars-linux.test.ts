import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HEALTHY_LINUX_PROD_STATE, LINUX_PROD_HOST_VACCINES, runVaccineSuite,
} from './index.ts';

const GIB = 1024 ** 3;

test('LINUX_PROD_HOST_VACCINES have distinct SCAR origins and complete fixtures', () => {
  assert.deepEqual(LINUX_PROD_HOST_VACCINES.map((v) => v.scarOrigin), [
    'SCAR-046', 'SCAR-047', 'SCAR-048', 'SCAR-049', 'SCAR-050', 'SCAR-051',
  ]);
  const h = DEFAULT_HEALTHY_LINUX_PROD_STATE;
  assert.deepEqual(h, {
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
  });

  const byId = new Map(LINUX_PROD_HOST_VACCINES.map((v) => [v.id, v]));
  assert.deepEqual(byId.get('VAC-LINUX-CGROUP-HEADROOM')?.brokenFixture, {
    ...h,
    hostRamBytes: Math.round(7.6 * GIB),
    oomKills7d: 25,
    idleBrowserRssBytes: Math.round(2.01 * GIB),
    slices: [{ name: 'app-umbrella.slice', memoryMaxBytes: Math.round(7.2 * GIB), memoryCurrentBytes: Math.round(3.1 * GIB) }],
  });
  assert.deepEqual(byId.get('VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.brokenFixture, {
    ...h,
    pg: {
      ...h.pg,
      archiveMode: 'off',
      maxConnections: 100,
      sharedBuffersMb: 128,
      activeAndIdleConnections: 37,
      deadmanConfigured: false,
    },
  });
  assert.deepEqual(byId.get('VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.brokenFixture, {
    ...h,
    sshPortRateLimited: false,
    listeners: [
      ...h.listeners,
      { address: '::', port: 5900, process: 'x11vnc' },
      { address: '0.0.0.0', port: 18081, process: 'media-api' },
    ],
  });
  assert.deepEqual(byId.get('VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.brokenFixture, {
    ...h,
    maxIdenticalWarnLines24h: 1461,
    hasIntentional401Probe: true,
    deadUpstreamErrorUnits: ['door-watch.service'],
  });
  assert.deepEqual(byId.get('VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.brokenFixture, {
    ...h,
    failedUserUnits: ['hub-sync.service', 'dev-restore.service'],
    releaseDirCount: 47,
    exitedContainerCount: 31,
    staleCaddyBackupCount: 30,
  });
  assert.deepEqual(byId.get('VAC-LINUX-EDGE-TLS-HEADERS')?.brokenFixture, {
    ...h,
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
  });

  for (const vaccine of LINUX_PROD_HOST_VACCINES) {
    assert.ok(vaccine.invariant.trim().length > 0);
    assert.deepEqual(
      Object.keys(vaccine.brokenFixture).toSorted(),
      Object.keys(DEFAULT_HEALTHY_LINUX_PROD_STATE).toSorted(),
    );
    assert.deepEqual(vaccine.fixedFixture, DEFAULT_HEALTHY_LINUX_PROD_STATE);
  }
});

test('LINUX_PROD_HOST_VACCINES pass all broken/fixed self-tests and healthy target', () => {
  const report = runVaccineSuite(LINUX_PROD_HOST_VACCINES, DEFAULT_HEALTHY_LINUX_PROD_STATE);
  assert.equal(report.total, 6);
  assert.equal(report.selfTestsPassed, 6);
  assert.equal(report.targetPassed, 6);
  assert.equal(report.ok, true);
});

test('LINUX_PROD_HOST_VACCINES enforce exact boundary thresholds across all 6 invariants', () => {
  const h = DEFAULT_HEALTHY_LINUX_PROD_STATE;
  const check = (patch: Partial<typeof h>, id: string) =>
    runVaccineSuite(LINUX_PROD_HOST_VACCINES, { ...h, ...patch }).rows.find((r) => r.id === id);

  // Layer 1: cgroup 85% ceiling, OOM, disk 80%, swap 80%, idle browser 25%
  const capOk = Math.floor(0.85 * h.hostRamBytes);
  const capOver = Math.ceil(0.86 * h.hostRamBytes);
  assert.equal(
    check({ slices: [{ name: 's', memoryMaxBytes: capOk, memoryCurrentBytes: GIB }] }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed,
    true,
  );
  assert.equal(
    check({ slices: [{ name: 's', memoryMaxBytes: null, memoryCurrentBytes: GIB }] }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed,
    true,
  );
  const overSlice = check({ slices: [{ name: 's', memoryMaxBytes: capOver, memoryCurrentBytes: GIB }] }, 'VAC-LINUX-CGROUP-HEADROOM');
  assert.equal(overSlice?.targetPassed, false);
  assert.match(overSlice?.detail ?? '', /86% of HostRAM/);
  assert.equal(
    check({ hostRamBytes: 0, slices: [{ name: 's', memoryMaxBytes: capOver, memoryCurrentBytes: GIB }] }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed,
    true,
  );
  assert.equal(check({ oomKills7d: 0 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, true);
  assert.equal(check({ oomKills7d: 1 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, false);
  assert.equal(check({ diskUsedPct: 79 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, true);
  assert.equal(check({ diskUsedPct: 80 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, false);
  assert.equal(check({ swapUsedPct: 79 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, true);
  assert.equal(check({ swapUsedPct: 80 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, false);
  assert.equal(
    check({ idleBrowserRssBytes: Math.floor(0.25 * h.hostRamBytes) }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed,
    true,
  );
  const overBrowser = check({ idleBrowserRssBytes: Math.ceil(0.26 * h.hostRamBytes) }, 'VAC-LINUX-CGROUP-HEADROOM');
  assert.equal(overBrowser?.targetPassed, false);
  assert.match(overBrowser?.detail ?? '', /26% of HostRAM/);
  assert.equal(
    check({ hostRamBytes: 0, idleBrowserRssBytes: Math.ceil(0.26 * h.hostRamBytes) }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed,
    true,
  );

  // Layer 3: PG effective runtime durability & deadman
  assert.equal(check({ pg: { ...h.pg, archiveMode: 'off' } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, maxConnections: 200 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, true);
  assert.equal(check({ pg: { ...h.pg, maxConnections: 199 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, sharedBuffersMb: 512 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, true);
  assert.equal(check({ pg: { ...h.pg, sharedBuffersMb: 511 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, archiverFailedCount: 0 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, true);
  assert.equal(check({ pg: { ...h.pg, archiverFailedCount: 1 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(
    check({ pg: { ...h.pg, activeAndIdleConnections: 120, maxConnections: 400 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed,
    true,
  );
  const overConn = check(
    { pg: { ...h.pg, activeAndIdleConnections: 124, maxConnections: 400 } },
    'VAC-LINUX-PG-EFFECTIVE-DURABILITY',
  );
  assert.equal(overConn?.targetPassed, false);
  assert.match(overConn?.detail ?? '', /31% of max_connections/);
  assert.equal(
    check({ pg: { ...h.pg, maxConnections: 0, minMaxConnections: 0, activeAndIdleConnections: 5 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed,
    true,
  );
  assert.equal(check({ pg: { ...h.pg, lastBackupAgeHours: 36 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, true);
  assert.equal(check({ pg: { ...h.pg, lastBackupAgeHours: 37 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, lastRestoreDrillAgeDays: 14 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, true);
  assert.equal(check({ pg: { ...h.pg, lastRestoreDrillAgeDays: 15 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, deadmanConfigured: false } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);

  // Layer 4: UFW, SSH, loopback-first sockets
  assert.equal(check({ ufwActive: false }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed, false);
  assert.equal(check({ sshPasswordAuth: true }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed, false);
  assert.equal(check({ sshPortRateLimited: false }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed, false);
  for (const addr of ['0.0.0.0', '*', '::', '[::]', ':::', '  ::  ']) {
    const res = check(
      { listeners: [...h.listeners, { address: addr, port: 18081, process: 'media' }] },
      'VAC-LINUX-LOOPBACK-FIRST-SOCKETS',
    );
    assert.equal(res?.targetPassed, false, `expected wildcard ${addr} to fail`);
    assert.match(res?.detail ?? '', /media@/);
  }
  const publicListeners = [
    { address: '0.0.0.0', port: 22, process: 'sshd' },
    { address: '*', port: 80, process: 'caddy' },
  ];
  assert.equal(
    check({ listeners: publicListeners }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed,
    true,
  );
  const loopbackListeners = [
    { address: '127.0.0.1', port: 9999, process: 'app' },
    { address: '::1', port: 9998, process: 'app' },
  ];
  assert.equal(
    check({ listeners: loopbackListeners }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed,
    true,
  );

  // Layer 6: log noise & 401 probes & dead upstreams
  assert.equal(check({ maxIdenticalWarnLines24h: 500 }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.targetPassed, true);
  assert.equal(check({ maxIdenticalWarnLines24h: 501 }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.targetPassed, false);
  assert.equal(check({ hasIntentional401Probe: true }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.targetPassed, false);
  const deadUp = check({ deadUpstreamErrorUnits: ['watch.service'] }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE');
  assert.equal(deadUp?.targetPassed, false);
  assert.match(deadUp?.detail ?? '', /watch\.service/);

  // Layer 2: retention & failed units & Caddyfile.bak
  assert.equal(check({ failedSystemUnits: ['api.service'] }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ failedUserUnits: ['sync.service'] }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ releaseDirCount: 10 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, true);
  assert.equal(check({ releaseDirCount: 11 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ exitedContainerCount: 5 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, true);
  assert.equal(check({ exitedContainerCount: 6 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ staleCaddyBackupCount: 0 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, true);
  assert.equal(check({ staleCaddyBackupCount: 1 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);

  // Layer 5: edge TLS & headers
  const baseEdge = h.edgeEndpoints[0];
  assert.ok(baseEdge !== undefined);
  assert.equal(check({ edgeEndpoints: [{ ...baseEdge, status: 499 }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed, true);
  assert.equal(check({ edgeEndpoints: [{ ...baseEdge, status: 500 }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed, false);
  assert.equal(check({ edgeEndpoints: [{ ...baseEdge, status: 0 }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed, false);
  assert.equal(check({ edgeEndpoints: [{ ...baseEdge, certDaysRemaining: 30 }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed, true);
  assert.equal(check({ edgeEndpoints: [{ ...baseEdge, certDaysRemaining: 29 }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed, false);
  const noHsts = check({ edgeEndpoints: [{ ...baseEdge, hasHsts: false }] }, 'VAC-LINUX-EDGE-TLS-HEADERS');
  assert.equal(noHsts?.targetPassed, false);
  assert.match(noHsts?.detail ?? '', /HSTS/);
  const noNosniff = check({ edgeEndpoints: [{ ...baseEdge, hasNosniff: false }] }, 'VAC-LINUX-EDGE-TLS-HEADERS');
  assert.equal(noNosniff?.targetPassed, false);
  assert.match(noNosniff?.detail ?? '', /nosniff/);
  const noRef = check({ edgeEndpoints: [{ ...baseEdge, hasReferrerPolicy: false }] }, 'VAC-LINUX-EDGE-TLS-HEADERS');
  assert.equal(noRef?.targetPassed, false);
  assert.match(noRef?.detail ?? '', /Referrer-Policy/);
  const noCsp = check({ edgeEndpoints: [{ ...baseEdge, hasCsp: false, requireCsp: true }] }, 'VAC-LINUX-EDGE-TLS-HEADERS');
  assert.equal(noCsp?.targetPassed, false);
  assert.match(noCsp?.detail ?? '', /CSP/);
  assert.equal(
    check({ edgeEndpoints: [{ ...baseEdge, hasCsp: false, requireCsp: false }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed,
    true,
  );
});
