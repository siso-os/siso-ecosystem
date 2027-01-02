// Generic fail-closed pre-flight safety guard for live production infrastructure (`bedrock-live-guard`).
// Evaluates active-session telemetry, non-show activity, shared-supervisor blast radius, DEV proof,
// git provenance, mandatory 1-line rollback command, and env-vs-dist parity drift before any live mutation.
// Fail-closed exit codes:
//   0 = ALLOW_READ_ONLY or ALLOW_WINDOW_CLEAR
//   2 = BLOCK_LIVE_IN_USE (active session, prep/upload work, recent traffic, or shared supervisor active)
//   3 = BLOCK_UNTESTED_OR_DRIFT (missing DEV proof, missing rollback, un-PR'd hot-patch, or env/dist drift)
//   4 = BLOCK_HOST_UNREACHABLE (probe failed; never assume an unreachable host is idle)

export type LiveGuardAction = 'read' | 'edit' | 'restart' | 'deploy';
export type LiveGuardBlastRadius = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type LiveGuardStatus =
  | 'ALLOW_READ_ONLY'
  | 'ALLOW_WINDOW_CLEAR'
  | 'BLOCK_LIVE_IN_USE'
  | 'BLOCK_UNTESTED_OR_DRIFT'
  | 'BLOCK_HOST_UNREACHABLE';

export interface LiveGuardSurfacePolicy {
  readonly surface: string;
  readonly blastRadius: LiveGuardBlastRadius;
  readonly requiredHosts: readonly string[];
  readonly isSharedSupervisor?: boolean;
  readonly protectsLiveSessions?: boolean;
  readonly protectsActiveUploads?: boolean;
  readonly protectsRecentTraffic?: boolean;
}

export interface LiveGuardHostTelemetry {
  readonly host: string;
  readonly reachable: boolean;
  readonly error?: string;
  /** Active real-time sessions (e.g., on-air shows, open calls, active streams). */
  readonly activeSessions: number;
  /** Active interactive jobs (e.g., browser upload containers, phone setup preps). */
  readonly activeUploadsOrPreps: number;
  /** Non-probe user hits in the recent quiet-window (e.g., last 5 minutes). */
  readonly recentTrafficHits: number;
  /** True when prod env enables a feature/route that the running bundle ignores (env-vs-dist drift). */
  readonly envDistDrift: boolean;
  readonly envDistDriftDetail?: string;
  readonly activeRelease?: string | null;
}

export interface LiveGuardRequest {
  readonly surface: string;
  readonly action: LiveGuardAction;
  readonly devProof?: string | null;
  readonly inGit?: boolean;
  readonly rollback?: string | null;
  readonly emergencyOutage?: string | null;
}

export interface LiveGuardVerdict {
  readonly schema: 'siso.live-guard/1';
  readonly status: LiveGuardStatus;
  readonly exitCode: 0 | 2 | 3 | 4;
  readonly surface: string;
  readonly action: LiveGuardAction;
  readonly blastRadius: LiveGuardBlastRadius;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly hosts: readonly LiveGuardHostTelemetry[];
}

export interface LiveGuardProbeAdapter {
  readonly probeHosts: (hosts: readonly string[]) => Promise<readonly LiveGuardHostTelemetry[]>;
}

const VALID_ACTIONS: ReadonlySet<string> = new Set(['read', 'edit', 'restart', 'deploy']);

export function evaluateBedrockLiveGuard(
  hosts: readonly LiveGuardHostTelemetry[],
  policy: LiveGuardSurfacePolicy,
  request: LiveGuardRequest,
): LiveGuardVerdict {
  if (!VALID_ACTIONS.has(request.action)) {
    throw new Error(`Invalid live-guard action "${String(request.action)}"`);
  }
  const blastRadius: LiveGuardBlastRadius = request.action === 'read' ? 'LOW' : policy.blastRadius;
  const byHost = new Map(hosts.map((h) => [h.host, h]));
  const warnings: string[] = [];

  for (const h of hosts) {
    if (h.reachable && h.envDistDrift) {
      warnings.push(
        h.envDistDriftDetail?.trim()
          || `CRITICAL_DRIFT on ${h.host}: prod env enables a setting that the running bundle ignores.`,
      );
    }
  }

  if (request.action === 'read') {
    for (const reqHost of policy.requiredHosts) {
      const h = byHost.get(reqHost);
      if (!h || !h.reachable) {
        warnings.push(`Host ${reqHost} probe unreachable: ${h?.error ?? 'missing telemetry'}`);
      }
    }
    return {
      schema: 'siso.live-guard/1',
      status: 'ALLOW_READ_ONLY',
      exitCode: 0,
      surface: request.surface,
      action: request.action,
      blastRadius,
      blockers: [],
      warnings,
      hosts,
    };
  }

  // 1. Fail closed on unreachable required hosts.
  const reachBlockers: string[] = [];
  for (const reqHost of policy.requiredHosts) {
    const h = byHost.get(reqHost);
    if (!h || !h.reachable) {
      reachBlockers.push(
        `Required host "${reqHost}" unreachable (${h?.error ?? 'missing telemetry'}) — refusing mutation fail-closed.`,
      );
    }
  }
  if (reachBlockers.length > 0) {
    return {
      schema: 'siso.live-guard/1',
      status: 'BLOCK_HOST_UNREACHABLE',
      exitCode: 4,
      surface: request.surface,
      action: request.action,
      blastRadius,
      blockers: reachBlockers,
      warnings,
      hosts,
    };
  }

  const isEmergency = Boolean(request.emergencyOutage && request.emergencyOutage.trim().length >= 8);
  const relevantHosts = policy.requiredHosts.map((name) => byHost.get(name)).filter((h): h is LiveGuardHostTelemetry => h !== undefined);
  const liveBlockers: string[] = [];

  // 2. Active live sessions and shared-supervisor protection (NEVER waived, even in emergency).
  for (const h of relevantHosts) {
    if ((policy.protectsLiveSessions ?? true) && h.activeSessions > 0) {
      liveBlockers.push(`Host "${h.host}" has ${h.activeSessions} active live session(s) — wait until sessions end.`);
    }
    if ((policy.protectsActiveUploads ?? true) && h.activeUploadsOrPreps > 0 && !isEmergency) {
      liveBlockers.push(`Host "${h.host}" has ${h.activeUploadsOrPreps} active upload/prep task(s) — do not interrupt.`);
    }
    if (policy.isSharedSupervisor && (h.activeSessions > 0 || h.activeUploadsOrPreps > 0 || h.recentTrafficHits > 0)) {
      liveBlockers.push(
        `Shared supervisor on "${h.host}" cannot be restarted while any session, upload/prep, or recent traffic is active.`,
      );
    }
    if (!isEmergency && (policy.protectsRecentTraffic ?? true) && h.recentTrafficHits > 0) {
      liveBlockers.push(
        `Host "${h.host}" served ${h.recentTrafficHits} recent interactive hit(s) — wait for a quiet window or prove on DEV.`,
      );
    }
  }

  if (isEmergency) {
    warnings.push(
      `EMERGENCY_OUTAGE override active ("${request.emergencyOutage?.trim()}"): non-session traffic check waived; `
        + 'live-session and shared-supervisor blocks remain enforced.',
    );
  }

  if (liveBlockers.length > 0) {
    return {
      schema: 'siso.live-guard/1',
      status: 'BLOCK_LIVE_IN_USE',
      exitCode: 2,
      surface: request.surface,
      action: request.action,
      blastRadius,
      blockers: liveBlockers,
      warnings,
      hosts,
    };
  }

  // 3. First-principles hygiene: 1-line rollback, DEV proof, git provenance, and zero env-vs-dist drift.
  const hygieneBlockers: string[] = [];
  if (!request.rollback || request.rollback.trim().length < 5) {
    hygieneBlockers.push('Missing rollback command — supply an exact 1-line revert command before touching LIVE.');
  }
  if (!isEmergency && (!request.devProof || request.devProof.trim().length < 4)) {
    hygieneBlockers.push('Missing DEV proof — verify the change on isolated DEV before touching LIVE.');
  }
  if (!request.inGit) {
    if (isEmergency) {
      warnings.push('PR_REQUIRED_SAME_TURN: emergency hot-patch without --in-git must open a permanent git PR in the same turn.');
    } else {
      hygieneBlockers.push('Missing --in-git — non-emergency LIVE changes must land in git, never as lone disk hot-patches.');
    }
  }
  if (!isEmergency) {
    for (const h of relevantHosts) {
      if (h.envDistDrift) {
        hygieneBlockers.push(`Refusing ${request.action} on "${h.host}" while env-vs-dist drift is present — land the fix first.`);
      }
    }
  }

  if (hygieneBlockers.length > 0) {
    return {
      schema: 'siso.live-guard/1',
      status: 'BLOCK_UNTESTED_OR_DRIFT',
      exitCode: 3,
      surface: request.surface,
      action: request.action,
      blastRadius,
      blockers: hygieneBlockers,
      warnings,
      hosts,
    };
  }

  return {
    schema: 'siso.live-guard/1',
    status: 'ALLOW_WINDOW_CLEAR',
    exitCode: 0,
    surface: request.surface,
    action: request.action,
    blastRadius,
    blockers: [],
    warnings,
    hosts,
  };
}

export async function runBedrockLiveGuard(
  adapter: LiveGuardProbeAdapter,
  policy: LiveGuardSurfacePolicy,
  request: LiveGuardRequest,
): Promise<LiveGuardVerdict> {
  const telemetry = await adapter.probeHosts(policy.requiredHosts);
  return evaluateBedrockLiveGuard(telemetry, policy, request);
}
