import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateBedrockLiveGuard, evaluateRestoreDrill, evaluateWalkGate, oppositeSlot, planAtomicSlotSwitch,
  runBedrockLiveGuard, selectPrunableReleases,
  type AtomicSlotSwitchInput, type LiveGuardHostTelemetry, type LiveGuardSurfacePolicy, type RestoreDrillInput,
  type WalkGateInput,
} from './index.ts';

const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';
const ART_HASH = 'a'.repeat(64);
const NOW = Date.parse('2027-01-02T00:00:00Z');

const STREAM_POLICY: LiveGuardSurfacePolicy = {
  surface: 'streaming-box',
  blastRadius: 'CRITICAL',
  requiredHosts: ['us-box', 'eu-core'],
  protectsLiveSessions: true,
  protectsActiveUploads: true,
  protectsRecentTraffic: true,
};

function quietHost(host: string): LiveGuardHostTelemetry {
  return {
    host,
    reachable: true,
    activeSessions: 0,
    activeUploadsOrPreps: 0,
    recentTrafficHits: 0,
    envDistDrift: false,
    activeRelease: SHA_A,
  };
}

test('bedrock-live-guard allows read-only even with drift warning, and clears quiet mutations with proof', async () => {
  const readVerdict = evaluateBedrockLiveGuard(
    [quietHost('us-box'), { ...quietHost('eu-core'), envDistDrift: true }],
    STREAM_POLICY,
    { surface: 'streaming-box', action: 'read' },
  );
  assert.equal(readVerdict.exitCode, 0);
  assert.equal(readVerdict.status, 'ALLOW_READ_ONLY');
  assert.equal(readVerdict.blastRadius, 'LOW');
  assert.equal(readVerdict.warnings.length, 1);

  const clearVerdict = await runBedrockLiveGuard(
    { probeHosts: async (hosts) => hosts.map(quietHost) },
    STREAM_POLICY,
    {
      surface: 'streaming-box',
      action: 'deploy',
      devProof: 'dev-sha-2222',
      inGit: true,
      rollback: 'release-box switch --slot a --sha 1111111',
    },
  );
  assert.equal(clearVerdict.exitCode, 0);
  assert.equal(clearVerdict.status, 'ALLOW_WINDOW_CLEAR');
  assert.equal(clearVerdict.blastRadius, 'CRITICAL');
});

test('bedrock-live-guard fails closed with exit 4 on unreachable, 2 on live-in-use, and 3 on hygiene/drift', () => {
  const unreach = evaluateBedrockLiveGuard(
    [{ ...quietHost('us-box'), reachable: false, error: 'ssh timeout' }, quietHost('eu-core')],
    STREAM_POLICY,
    { surface: 'streaming-box', action: 'deploy', devProof: 'ok', inGit: true, rollback: 'revert cmd' },
  );
  assert.equal(unreach.exitCode, 4);
  assert.equal(unreach.status, 'BLOCK_HOST_UNREACHABLE');

  const liveOnAir = evaluateBedrockLiveGuard(
    [{ ...quietHost('us-box'), activeSessions: 1 }, quietHost('eu-core')],
    STREAM_POLICY,
    {
      surface: 'streaming-box',
      action: 'restart',
      emergencyOutage: 'critical outage on api',
      rollback: 'revert cmd',
    },
  );
  // Active live session MUST block even with emergencyOutage!
  assert.equal(liveOnAir.exitCode, 2);
  assert.equal(liveOnAir.status, 'BLOCK_LIVE_IN_USE');

  const sharedSup = evaluateBedrockLiveGuard(
    [{ ...quietHost('eu-core'), recentTrafficHits: 3 }],
    { surface: 'shared-supervisor', blastRadius: 'CRITICAL', requiredHosts: ['eu-core'], isSharedSupervisor: true },
    { surface: 'shared-supervisor', action: 'restart', emergencyOutage: 'outage restore', rollback: 'revert cmd' },
  );
  assert.equal(sharedSup.exitCode, 2);

  const missingHygiene = evaluateBedrockLiveGuard(
    [quietHost('us-box'), { ...quietHost('eu-core'), envDistDrift: true }],
    STREAM_POLICY,
    { surface: 'streaming-box', action: 'deploy' },
  );
  assert.equal(missingHygiene.exitCode, 3);
  assert.equal(missingHygiene.status, 'BLOCK_UNTESTED_OR_DRIFT');
  assert.equal(missingHygiene.blockers.length, 4);

  // Emergency outage waives recent traffic + dev-proof, keeps rollback requirement, warns PR_REQUIRED_SAME_TURN
  const emergency = evaluateBedrockLiveGuard(
    [{ ...quietHost('us-box'), recentTrafficHits: 5 }, quietHost('eu-core')],
    STREAM_POLICY,
    {
      surface: 'streaming-box',
      action: 'restart',
      emergencyOutage: 'restore broken login flow',
      rollback: 'systemctl restart app-a',
      inGit: false,
    },
  );
  assert.equal(emergency.exitCode, 0);
  assert.ok(emergency.warnings.some((w) => w.includes('PR_REQUIRED_SAME_TURN')));
});

test('planAtomicSlotSwitch enforces zero-downtime blue/green flip, locks, health, and retention', () => {
  assert.equal(oppositeSlot('a'), 'b');
  assert.equal(oppositeSlot('b'), 'a');

  const base: AtomicSlotSwitchInput = {
    activeSlot: 'a',
    activeSha: SHA_A,
    targetSha: SHA_B,
    expectedArtifactSha256: ART_HASH,
    verifiedArtifactSha256: ART_HASH,
    standbyHealth: { slot: 'b', httpStatus: 200, reportedSha: SHA_B, latencyMs: 85, dbOk: true },
    locks: { liveManual: true, liveHold: true, signedOrderSha: SHA_B },
    activeSessions: 0,
    existingReleaseShas: [SHA_B, SHA_A, 'r3', 'r4', 'r5', 'r6', 'r7'],
    keepReleases: 5,
  };
  const okPlan = planAtomicSlotSwitch(base);
  assert.equal(okPlan.ok, true);
  assert.equal(okPlan.toSlot, 'b');
  assert.deepEqual(okPlan.pruneCandidates, ['r6', 'r7']);
  assert.match(okPlan.rollbackCommand, new RegExp(SHA_A));

  // Pinned active SHA is never pruned even if older than keepReleases
  assert.deepEqual(selectPrunableReleases(['n1', 'n2', 'n3', 'n4', 'n5', SHA_A], [SHA_A], 3), ['n4', 'n5']);

  // Planted failures
  assert.equal(planAtomicSlotSwitch({ ...base, locks: { liveManual: true, liveHold: false, signedOrderSha: null } }).ok, false);
  assert.equal(planAtomicSlotSwitch({ ...base, activeSessions: 1 }).ok, false);
  assert.equal(planAtomicSlotSwitch({ ...base, verifiedArtifactSha256: 'b'.repeat(64) }).ok, false);
  assert.equal(planAtomicSlotSwitch({ ...base, standbyHealth: { ...base.standbyHealth, slot: 'a' } }).ok, false);
  assert.equal(planAtomicSlotSwitch({ ...base, standbyHealth: { ...base.standbyHealth, httpStatus: 502 } }).ok, false);
  assert.equal(planAtomicSlotSwitch({ ...base, standbyHealth: { ...base.standbyHealth, reportedSha: SHA_A } }).ok, false);
});

test('evaluateWalkGate enforces target SHA parity, journey pass, session parity, freshness, and rollback', () => {
  const base: WalkGateInput = {
    targetSha: SHA_B,
    walkedSha: SHA_B,
    walkedAtMs: NOW - 120_000,
    nowMs: NOW,
    steps: [
      { name: 'healthz', httpStatus: 200, serverErrors: 0, passed: true },
      { name: 'board-handoff', httpStatus: 200, serverErrors: 0, passed: true },
    ],
    baselineSignedInSites: ['site-a', 'site-b'],
    postWalkSignedInSites: ['site-a', 'site-b'],
    rollbackSlotReady: true,
  };
  assert.equal(evaluateWalkGate(base).ok, true);
  assert.equal(evaluateWalkGate({ ...base, walkedSha: SHA_A }).ok, false);
  assert.equal(evaluateWalkGate({ ...base, walkedAtMs: NOW - 7_200_000 }).ok, false);
  assert.equal(evaluateWalkGate({ ...base, postWalkSignedInSites: ['site-a'] }).lostSessions[0], 'site-b');
  assert.equal(evaluateWalkGate({ ...base, rollbackSlotReady: false }).ok, false);
  assert.equal(evaluateWalkGate({ ...base, steps: [{ name: 'boot', httpStatus: 502, serverErrors: 1, passed: false }] }).ok, false);
});

test('evaluateRestoreDrill enforces row-for-row parity, freshness, mandatory deadman, and PITR', () => {
  const base: RestoreDrillInput = {
    runId: '20270101T183835Z',
    encrypted: true,
    checksumsVerified: true,
    backupCompletedAtMs: NOW - 5 * 3_600_000,
    drillCompletedAtMs: NOW - 2 * 86_400_000,
    nowMs: NOW,
    sourceTables: 381,
    restoredTables: 381,
    sourceRows: 54_429,
    restoredRows: 54_429,
    rowMismatchCount: 0,
    deadmanConfigured: true,
    deadmanStatus: 'ok',
    deadmanLastPingAgeHours: 5,
    pgArchiveMode: 'on',
    pgArchiverFailedCount: 0,
    requirePitr: true,
  };
  assert.equal(evaluateRestoreDrill(base).ok, true);
  assert.equal(evaluateRestoreDrill({ ...base, deadmanConfigured: false, deadmanStatus: 'not_configured' }).ok, false);
  assert.equal(evaluateRestoreDrill({ ...base, pgArchiveMode: 'off' }).ok, false);
  assert.equal(evaluateRestoreDrill({ ...base, restoredRows: 54_428 }).ok, false);
  assert.equal(evaluateRestoreDrill({ ...base, backupCompletedAtMs: NOW - 40 * 3_600_000 }).ok, false);
  assert.equal(evaluateRestoreDrill({ ...base, drillCompletedAtMs: NOW - 20 * 86_400_000 }).ok, false);
  assert.equal(evaluateRestoreDrill({ ...base, sourceTables: 0, restoredTables: 0 }).ok, false);
  assert.equal(evaluateRestoreDrill({ ...base, encrypted: false }).ok, false);
});
