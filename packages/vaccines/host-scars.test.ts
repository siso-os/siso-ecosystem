import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_HEALTHY_HOST_STATE, HOST_SCAR_VACCINES } from './host-scars.ts';
import { runVaccineSuite } from './vaccine.ts';

test('host vaccines have distinct registry origins, documented rules and complete fixtures', () => {
  assert.deepEqual(HOST_SCAR_VACCINES.map((v) => v.scarOrigin), [
    'SCAR-027', 'SCAR-028', 'SCAR-029', 'SCAR-030', 'SCAR-031', 'SCAR-032', 'SCAR-033', 'SCAR-034',
  ]);
  for (const vaccine of HOST_SCAR_VACCINES) {
    assert.ok(vaccine.invariant.trim().length > 0);
    assert.deepEqual(Object.keys(vaccine.brokenFixture).toSorted(), Object.keys(DEFAULT_HEALTHY_HOST_STATE).toSorted());
    assert.deepEqual(vaccine.fixedFixture, DEFAULT_HEALTHY_HOST_STATE);
  }
});

test('HOST_SCAR_VACCINES pass all broken/fixed self-tests and healthy target', () => {
  const report = runVaccineSuite(HOST_SCAR_VACCINES, DEFAULT_HEALTHY_HOST_STATE);
  assert.equal(report.total, 8);
  assert.equal(report.selfTestsPassed, 8);
  assert.equal(report.targetPassed, 8);
  assert.equal(report.ok, true);
});

test('HOST_SCAR_VACCINES catch every macOS/host failure mode', () => {
  const fsevents = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    testPgNoLogMarker: false,
  });
  assert.equal(fsevents.ok, false);
  assert.equal(fsevents.rows.find((r) => r.id === 'VAC-HOST-FSEVENTS-NOLOG')?.targetPassed, false);

  const staticVm = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    hostRamGiB: 24,
    staticVmRamGiB: 12,
  });
  assert.equal(staticVm.ok, false);
  assert.equal(staticVm.rows.find((r) => r.id === 'VAC-HOST-UNIFIED-MEM-BUDGET')?.targetPassed, false);

  const thrash = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    swapPageoutsPerMin: 25_000,
  });
  assert.equal(thrash.ok, false);
  assert.equal(thrash.rows.find((r) => r.id === 'VAC-HOST-UNIFIED-MEM-BUDGET')?.targetPassed, false);

  const sparseTrunc = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    logRotationScript: ': > vm.stderr.log',
  });
  assert.equal(sparseTrunc.ok, false);
  assert.equal(sparseTrunc.rows.find((r) => r.id === 'VAC-HOST-SPARSE-LOG-TRUNC')?.targetPassed, false);

  const envSource = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    serviceRunnerScript: '. /etc/service.env && exec node app.js',
  });
  assert.equal(envSource.ok, false);
  assert.equal(envSource.rows.find((r) => r.id === 'VAC-HOST-SAFE-ENV-LOADER')?.targetPassed, false);

  const secretLeak = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    workspaceCleanup: {
      hasBrowserLocalState: true,
      hasBrowserDefaultDir: true,
      hasSecretFile: true,
      allowedCleanup: true,
    },
  });
  assert.equal(secretLeak.ok, false);
  assert.equal(secretLeak.rows.find((r) => r.id === 'VAC-HOST-BROWSER-PROFILE-CLEANUP')?.targetPassed, false);

  const unguardedDocker = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    nativeDaemonScript: 'docker ps --format "{{.Names}}"',
  });
  assert.equal(unguardedDocker.ok, false);
  assert.equal(unguardedDocker.rows.find((r) => r.id === 'VAC-HOST-NATIVE-CUTOVER-PARITY')?.targetPassed, false);

  const staleDaemon = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    daemonWatchdog: { failedPeriodicJobs: [], maxHeartbeatAgeSec: 180, hasDockerSockErrors: false },
  });
  assert.equal(staleDaemon.ok, false);
  assert.equal(staleDaemon.rows.find((r) => r.id === 'VAC-HOST-DAEMON-WATCHDOG')?.targetPassed, false);

  const silentPushFail = runVaccineSuite(HOST_SCAR_VACCINES, {
    ...DEFAULT_HEALTHY_HOST_STATE,
    landGate: { checksExitCode: 0, pushExitCode: 1, allowedMergeOrSkip: true },
  });
  assert.equal(silentPushFail.ok, false);
  assert.equal(silentPushFail.rows.find((r) => r.id === 'VAC-GATE-NO-SILENT-STALE-PUSH')?.targetPassed, false);
});

test('host thresholds include the memory limits and allow a 90-second heartbeat', () => {
  const healthy = DEFAULT_HEALTHY_HOST_STATE;
  const passes = (changes: Partial<typeof healthy>) =>
    runVaccineSuite(HOST_SCAR_VACCINES, { ...healthy, ...changes }).ok;
  assert.equal(passes({ hostRamGiB: 32, staticVmRamGiB: 12.8 }), false);
  assert.equal(passes({ hostRamGiB: 32, staticVmRamGiB: 12 }), true);
  assert.equal(passes({ hostRamGiB: 64, staticVmRamGiB: 32 }), true);
  assert.equal(passes({ fseventsdRssGiB: 2 }), false);
  assert.equal(passes({ swapPageoutsPerMin: 10_000 }), false);
  assert.equal(passes({ platform: 'linux', testPgNoLogMarker: false }), true);
  const watchdog = healthy.daemonWatchdog;
  assert.equal(passes({ daemonWatchdog: { ...watchdog, maxHeartbeatAgeSec: 90 } }), true);
  assert.equal(passes({ daemonWatchdog: { ...watchdog, failedPeriodicJobs: ['probe'] } }), false);
  assert.equal(passes({ daemonWatchdog: { ...watchdog, hasDockerSockErrors: true } }), false);
  assert.equal(passes({ landGate: { checksExitCode: 1, pushExitCode: 0, allowedMergeOrSkip: true } }), false);
  assert.equal(passes({ landGate: { checksExitCode: 1, pushExitCode: 1, allowedMergeOrSkip: false } }), true);
});

test('healthy reference has fresh telemetry, clean exits and a disposable browser profile', () => {
  const host = DEFAULT_HEALTHY_HOST_STATE;
  assert.equal(host.swapPageoutsPerMin, 0);
  assert.ok(host.daemonWatchdog.maxHeartbeatAgeSec <= 90);
  assert.deepEqual(host.landGate, { checksExitCode: 0, pushExitCode: 0, allowedMergeOrSkip: false });
  assert.equal(host.workspaceCleanup.hasBrowserLocalState, true);
  assert.equal(host.workspaceCleanup.hasBrowserDefaultDir, true);
  for (const missing of ['hasBrowserLocalState', 'hasBrowserDefaultDir']) {
    const workspaceCleanup = { ...host.workspaceCleanup, [missing]: false, allowedCleanup: false };
    assert.ok(runVaccineSuite(HOST_SCAR_VACCINES, { ...host, workspaceCleanup }).ok);
  }
});
