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
    check({ slices: [{ name: 's', memoryMaxBytes: capOver, memoryCurrentBytes: GIB }] }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed,
    false,
  );
  assert.equal(check({ oomKills7d: 1 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, false);
  assert.equal(check({ diskUsedPct: 80 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, false);
  assert.equal(check({ swapUsedPct: 80 }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, false);
  assert.equal(check({ idleBrowserRssBytes: Math.ceil(0.26 * h.hostRamBytes) }, 'VAC-LINUX-CGROUP-HEADROOM')?.targetPassed, false);

  // Layer 3: PG effective runtime durability & deadman
  assert.equal(check({ pg: { ...h.pg, archiveMode: 'off' } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, maxConnections: 100 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, sharedBuffersMb: 128 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, archiverFailedCount: 1 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, lastBackupAgeHours: 37 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, lastRestoreDrillAgeDays: 15 } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);
  assert.equal(check({ pg: { ...h.pg, deadmanConfigured: false } }, 'VAC-LINUX-PG-EFFECTIVE-DURABILITY')?.targetPassed, false);

  // Layer 4: UFW, SSH, loopback-first sockets
  assert.equal(check({ ufwActive: false }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed, false);
  assert.equal(check({ sshPasswordAuth: true }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed, false);
  assert.equal(check({ sshPortRateLimited: false }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed, false);
  assert.equal(
    check({ listeners: [...h.listeners, { address: '0.0.0.0', port: 18081, process: 'media' }] }, 'VAC-LINUX-LOOPBACK-FIRST-SOCKETS')?.targetPassed,
    false,
  );

  // Layer 6: log noise & 401 probes & dead upstreams
  assert.equal(check({ maxIdenticalWarnLines24h: 500 }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.targetPassed, true);
  assert.equal(check({ maxIdenticalWarnLines24h: 501 }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.targetPassed, false);
  assert.equal(check({ hasIntentional401Probe: true }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.targetPassed, false);
  assert.equal(check({ deadUpstreamErrorUnits: ['watch.service'] }, 'VAC-LINUX-LOG-NOISE-AND-DEAD-PROBE')?.targetPassed, false);

  // Layer 2: retention & failed units & Caddyfile.bak
  assert.equal(check({ failedSystemUnits: ['api.service'] }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ failedUserUnits: ['sync.service'] }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ releaseDirCount: 11 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ exitedContainerCount: 6 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);
  assert.equal(check({ staleCaddyBackupCount: 1 }, 'VAC-LINUX-RETENTION-AND-BAK-HYGIENE')?.targetPassed, false);

  // Layer 5: edge TLS & headers
  const baseEdge = h.edgeEndpoints[0];
  assert.ok(baseEdge !== undefined);
  assert.equal(
    check({ edgeEndpoints: [{ ...baseEdge, certDaysRemaining: 29 }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed,
    false,
  );
  assert.equal(
    check({ edgeEndpoints: [{ ...baseEdge, hasHsts: false }] }, 'VAC-LINUX-EDGE-TLS-HEADERS')?.targetPassed,
    false,
  );
});
