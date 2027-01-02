// Atomic release-box switch (zero-downtime blue/green slot-flip), walk-gate verification,
// and off-box encrypted backup + row-for-row restore-drill contract primitives.
// Pure, clock-injected invariants: zero ambient Date.now(), zero side effects, fail-closed verdicts.

export type ReleaseSlot = 'a' | 'b';

export interface ReleaseBoxLockState {
  readonly liveManual: boolean;
  readonly liveHold: boolean;
  readonly signedOrderSha: string | null;
}

export interface StandbyHealthProbe {
  readonly slot: ReleaseSlot;
  readonly httpStatus: number;
  readonly reportedSha: string;
  readonly latencyMs: number;
  readonly dbOk: boolean;
}

export interface AtomicSlotSwitchInput {
  readonly activeSlot: ReleaseSlot;
  readonly activeSha: string;
  readonly targetSha: string;
  readonly expectedArtifactSha256: string;
  readonly verifiedArtifactSha256: string;
  readonly standbyHealth: StandbyHealthProbe;
  readonly locks: ReleaseBoxLockState;
  readonly activeSessions: number;
  readonly existingReleaseShas: readonly string[];
  readonly keepReleases?: number;
  readonly maxStandbyLatencyMs?: number;
}

export interface AtomicSlotSwitchPlan {
  readonly schema: 'siso.release-box-switch/1';
  readonly ok: boolean;
  readonly fromSlot: ReleaseSlot;
  readonly toSlot: ReleaseSlot;
  readonly fromSha: string;
  readonly toSha: string;
  readonly rollbackCommand: string;
  readonly pruneCandidates: readonly string[];
  readonly violations: readonly string[];
}

export interface WalkJourneyStep {
  readonly name: string;
  readonly httpStatus: number;
  readonly serverErrors: number;
  readonly passed: boolean;
}

export interface WalkGateInput {
  readonly targetSha: string;
  readonly walkedSha: string;
  readonly walkedAtMs: number;
  readonly nowMs: number;
  readonly maxWalkAgeMs?: number;
  readonly steps: readonly WalkJourneyStep[];
  readonly baselineSignedInSites: readonly string[];
  readonly postWalkSignedInSites: readonly string[];
  readonly rollbackSlotReady: boolean;
}

export interface WalkGateVerdict {
  readonly schema: 'siso.walk-gate/1';
  readonly ok: boolean;
  readonly targetSha: string;
  readonly lostSessions: readonly string[];
  readonly failedSteps: readonly string[];
  readonly violations: readonly string[];
}

export interface RestoreDrillInput {
  readonly runId: string;
  readonly encrypted: boolean;
  readonly checksumsVerified: boolean;
  readonly backupCompletedAtMs: number;
  readonly drillCompletedAtMs: number;
  readonly nowMs: number;
  readonly sourceTables: number;
  readonly restoredTables: number;
  readonly sourceRows: number;
  readonly restoredRows: number;
  readonly rowMismatchCount: number;
  readonly deadmanConfigured: boolean;
  readonly deadmanStatus: 'ok' | 'not_configured' | 'stale' | 'error';
  readonly deadmanLastPingAgeHours: number | null;
  readonly maxBackupAgeHours?: number;
  readonly maxRestoreDrillDays?: number;
  readonly maxDeadmanAgeHours?: number;
  readonly pgArchiveMode?: string;
  readonly pgArchiverFailedCount?: number;
  readonly requirePitr?: boolean;
}

export interface RestoreDrillVerdict {
  readonly schema: 'siso.restore-drill/1';
  readonly ok: boolean;
  readonly runId: string;
  readonly backupAgeHours: number;
  readonly drillAgeDays: number;
  readonly violations: readonly string[];
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function oppositeSlot(slot: ReleaseSlot): ReleaseSlot {
  return slot === 'a' ? 'b' : 'a';
}

/**
 * Compute deterministic release directory retention: keeps newest `keepReleases` entries,
 * and NEVER prunes the active SHA, target SHA, or previous rollback SHA.
 */
export function selectPrunableReleases(
  existingReleaseShasNewestFirst: readonly string[],
  pinnedShas: readonly string[],
  keepReleases = 5,
): readonly string[] {
  const cap = Math.max(2, Math.min(keepReleases, 10));
  const pinned = new Set(pinnedShas.filter((s) => s.length > 0));
  const kept = new Set<string>();
  const prunable: string[] = [];
  for (const sha of existingReleaseShasNewestFirst) {
    if (pinned.has(sha) || kept.size < cap) {
      kept.add(sha);
    } else {
      prunable.push(sha);
    }
  }
  return prunable;
}

export function planAtomicSlotSwitch(input: AtomicSlotSwitchInput): AtomicSlotSwitchPlan {
  const toSlot = oppositeSlot(input.activeSlot);
  const violations: string[] = [];
  const maxLatencyMs = input.maxStandbyLatencyMs ?? 2000;

  if (!SHA_RE.test(input.activeSha)) violations.push(`invalid activeSha "${input.activeSha}"`);
  if (!SHA_RE.test(input.targetSha)) violations.push(`invalid targetSha "${input.targetSha}"`);
  if (input.activeSha === input.targetSha) violations.push('targetSha equals activeSha — refusing no-op slot flip');
  if (!SHA256_RE.test(input.expectedArtifactSha256) || input.expectedArtifactSha256 !== input.verifiedArtifactSha256) {
    violations.push('artifact SHA-256 verification failed or mismatched');
  }
  if (input.activeSessions > 0) {
    violations.push(`cannot switch live slot while ${input.activeSessions} active session(s) are on air`);
  }
  if ((input.locks.liveManual || input.locks.liveHold) && input.locks.signedOrderSha !== input.targetSha) {
    violations.push(
      `release wall active (liveManual=${String(input.locks.liveManual)}, liveHold=${String(input.locks.liveHold)}) `
        + `without matching signed order for ${input.targetSha}`,
    );
  }
  if (input.standbyHealth.slot !== toSlot) {
    violations.push(`standby health probe targeted active slot "${input.standbyHealth.slot}" instead of "${toSlot}"`);
  }
  if (input.standbyHealth.httpStatus !== 200 || !input.standbyHealth.dbOk) {
    violations.push(
      `standby slot "${toSlot}" unhealthy before upstream flip (status=${input.standbyHealth.httpStatus}, dbOk=${String(input.standbyHealth.dbOk)})`,
    );
  }
  if (input.standbyHealth.reportedSha !== input.targetSha) {
    violations.push(`standby slot "${toSlot}" reported SHA "${input.standbyHealth.reportedSha}", expected "${input.targetSha}"`);
  }
  if (input.standbyHealth.latencyMs > maxLatencyMs) {
    violations.push(`standby health latency ${input.standbyHealth.latencyMs}ms exceeds ${maxLatencyMs}ms cap`);
  }

  const pruneCandidates = selectPrunableReleases(
    input.existingReleaseShas,
    [input.activeSha, input.targetSha],
    input.keepReleases ?? 5,
  );

  return {
    schema: 'siso.release-box-switch/1',
    ok: violations.length === 0,
    fromSlot: input.activeSlot,
    toSlot,
    fromSha: input.activeSha,
    toSha: input.targetSha,
    rollbackCommand: `release-box switch --slot ${input.activeSlot} --sha ${input.activeSha}`,
    pruneCandidates,
    violations,
  };
}

export function evaluateWalkGate(input: WalkGateInput): WalkGateVerdict {
  const violations: string[] = [];
  const maxAgeMs = input.maxWalkAgeMs ?? 60 * 60 * 1000;

  if (!SHA_RE.test(input.targetSha)) violations.push(`invalid targetSha "${input.targetSha}"`);
  if (input.walkedSha !== input.targetSha) {
    violations.push(`walk receipt is for SHA "${input.walkedSha}", not target "${input.targetSha}"`);
  }
  const ageMs = input.nowMs - input.walkedAtMs;
  if (ageMs < 0) violations.push('walk timestamp is in the future');
  if (ageMs > maxAgeMs) {
    violations.push(`walk receipt stale (${Math.round(ageMs / 60_000)}m > ${Math.round(maxAgeMs / 60_000)}m max)`);
  }
  if (input.steps.length === 0) violations.push('walk-gate requires at least one verified journey step');

  const failedSteps = input.steps
    .filter((s) => !s.passed || s.serverErrors > 0 || s.httpStatus < 200 || s.httpStatus >= 400)
    .map((s) => `${s.name}(status=${s.httpStatus},5xx=${s.serverErrors})`);
  if (failedSteps.length > 0) {
    violations.push(`walk journey failed: ${failedSteps.join(', ')}`);
  }

  const postSet = new Set(input.postWalkSignedInSites);
  const lostSessions = input.baselineSignedInSites.filter((site) => !postSet.has(site));
  if (lostSessions.length > 0) {
    violations.push(`sign-in session parity regressed on: ${lostSessions.join(', ')}`);
  }
  if (!input.rollbackSlotReady) {
    violations.push('rollback path is not verified ready before promotion');
  }

  return {
    schema: 'siso.walk-gate/1',
    ok: violations.length === 0,
    targetSha: input.targetSha,
    lostSessions,
    failedSteps,
    violations,
  };
}

export function evaluateRestoreDrill(input: RestoreDrillInput): RestoreDrillVerdict {
  const violations: string[] = [];
  const maxBackupHours = input.maxBackupAgeHours ?? 36;
  const maxDrillDays = input.maxRestoreDrillDays ?? 14;
  const maxDeadmanHours = input.maxDeadmanAgeHours ?? 36;

  const backupAgeHours = Math.max(0, Number(((input.nowMs - input.backupCompletedAtMs) / 3_600_000).toFixed(2)));
  const drillAgeDays = Math.max(0, Number(((input.nowMs - input.drillCompletedAtMs) / 86_400_000).toFixed(2)));

  if (!input.encrypted) violations.push('off-box backup artifact is not encrypted');
  if (!input.checksumsVerified) violations.push('off-box backup SHA-256 checksums were not read-back verified');
  if (input.backupCompletedAtMs > input.nowMs) violations.push('backup timestamp is in the future');
  if (input.drillCompletedAtMs > input.nowMs) violations.push('restore-drill timestamp is in the future');
  if (backupAgeHours > maxBackupHours) {
    violations.push(`latest off-box backup age ${backupAgeHours}h exceeds ${maxBackupHours}h wall`);
  }
  if (drillAgeDays > maxDrillDays) {
    violations.push(`latest row-for-row restore drill age ${drillAgeDays}d exceeds ${maxDrillDays}d wall`);
  }
  if (input.sourceTables <= 0 || input.restoredTables <= 0) {
    violations.push('restore drill restored zero tables — vacuous drill refused');
  }
  if (input.restoredTables !== input.sourceTables) {
    violations.push(`table parity mismatch: restored ${input.restoredTables} vs source ${input.sourceTables}`);
  }
  if (input.restoredRows !== input.sourceRows || input.rowMismatchCount > 0) {
    violations.push(
      `row parity mismatch: restored ${input.restoredRows} vs source ${input.sourceRows} (mismatches=${input.rowMismatchCount})`,
    );
  }
  if (!input.deadmanConfigured || input.deadmanStatus !== 'ok') {
    violations.push(`mandatory backup deadman check failed (configured=${String(input.deadmanConfigured)}, status=${input.deadmanStatus})`);
  } else if (input.deadmanLastPingAgeHours === null || input.deadmanLastPingAgeHours > maxDeadmanHours) {
    violations.push(`backup deadman ping stale (${String(input.deadmanLastPingAgeHours)}h > ${maxDeadmanHours}h)`);
  }
  if (input.requirePitr) {
    if (input.pgArchiveMode !== 'on') {
      violations.push(`PITR required but live PG archive_mode=${String(input.pgArchiveMode ?? 'unknown')}`);
    }
    if ((input.pgArchiverFailedCount ?? 0) > 0) {
      violations.push(`PG WAL archiver has ${input.pgArchiverFailedCount} failed archival attempt(s)`);
    }
  }

  return {
    schema: 'siso.restore-drill/1',
    ok: violations.length === 0,
    runId: input.runId,
    backupAgeHours,
    drillAgeDays,
    violations,
  };
}
