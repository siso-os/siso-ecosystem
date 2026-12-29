// Chaos / Fault-Injection Gate (Testing OS #6): pure deterministic fault-injection & steady-state invariant harness.
// Injects 6 deterministic fault profiles via virtual clocks & fault controllers (zero real timers/sleep) and enforces
// 4 steady-state invariants (no silent corruption, bounded failure, idempotent recovery, no resource leak).
import { createHash } from 'node:crypto';
import { canonicalString } from './lib/holdout-effects.ts';

export const CHAOS_REPORT_SCHEMA = 'siso.chaos-report/1' as const;

export const FAULT_PROFILES = [
  'latency-spike',
  'network-disconnect',
  'disk-full-enospc',
  'clock-skew-jump',
  'partial-write-crash',
  'upstream-5xx-storm',
] as const;

export type FaultProfileId = (typeof FAULT_PROFILES)[number];

export type ChaosFaultCode =
  | 'LATENCY_SPIKE'
  | 'NETWORK_DISCONNECT'
  | 'DISK_FULL_ENOSPC'
  | 'CLOCK_SKEW_JUMP'
  | 'PARTIAL_WRITE_CRASH'
  | 'UPSTREAM_5XX_STORM'
  | 'STEP_BUDGET_EXCEEDED'
  | 'HUNG_OPERATION';

export type FaultPoint = 'latency' | 'network' | 'disk-write' | 'disk-commit' | 'clock' | 'upstream';

export type SteadyStateInvariantId =
  | 'no-silent-corruption'
  | 'bounded-failure'
  | 'idempotent-recovery'
  | 'no-resource-leak';

export interface ChaosFaultErrorInit {
  readonly code: ChaosFaultCode;
  readonly profile: FaultProfileId;
  readonly message: string;
  readonly retryable: boolean;
  readonly injectedAtStep: number;
  readonly status?: number;
  readonly errno?: string;
}

export class ChaosFaultError extends Error {
  override readonly name = 'ChaosFaultError';
  readonly code: ChaosFaultCode;
  readonly profile: FaultProfileId;
  readonly retryable: boolean;
  readonly injectedAtStep: number;
  readonly status?: number;
  readonly errno?: string;

  constructor(init: ChaosFaultErrorInit) {
    super(init.message);
    this.code = init.code;
    this.profile = init.profile;
    this.retryable = init.retryable;
    this.injectedAtStep = init.injectedAtStep;
    if (init.status !== undefined) this.status = init.status;
    if (init.errno !== undefined) this.errno = init.errno;
  }
}

export interface ChaosClock {
  now(): number;
  monotonicNow(): number;
  advance(ms: number): void;
  skew(deltaMs: number): void;
  skewObserved(): number;
}

export interface ChaosResourceTracker {
  acquire(kind: string, id?: string): () => void;
  openCount(): number;
  openHandles(): readonly string[];
}

export interface FaultProfileConfig {
  readonly latencyMs?: number;
  readonly deadlineMs?: number;
  readonly skewMs?: number;
  readonly partialWriteAfter?: number;
  readonly upstreamStatus?: number;
  readonly maxSteps?: number;
  readonly maxMicrotaskTurns?: number;
}

export interface FaultController {
  readonly profile: FaultProfileId | null;
  readonly faultActive: boolean;
  readonly clock: ChaosClock;
  readonly resources: ChaosResourceTracker;
  readonly deadlineMs: number;
  stepCount(): number;
  injectedCount(): number;
  checkpoint(point: FaultPoint, detail?: string): void;
  checkDeadline(startedMonoMs: number, deadlineMs?: number): void;
}

export interface ChaosOutcome {
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly detail?: string;
}

export interface InvariantVerdict {
  readonly ok: boolean;
  readonly detail?: string;
}

export interface ChaosTarget<S> {
  readonly name: string;
  createState(): S;
  execute(state: S, ctx: FaultController): Promise<ChaosOutcome> | ChaosOutcome;
  snapshot(state: S): unknown;
  checkInvariant(state: S): InvariantVerdict;
  openResources?(state: S): number;
}

export interface InvariantCheckResult {
  readonly id: SteadyStateInvariantId;
  readonly ok: boolean;
  readonly detail: string;
}

export interface FaultRunResult {
  readonly profile: FaultProfileId;
  readonly ok: boolean;
  readonly injectedCount: number;
  readonly steps: number;
  readonly outcome: ChaosOutcome;
  readonly preFaultHash: string;
  readonly postFaultHash: string;
  readonly recoveryHash: string;
  readonly openHandlesAfterFault: number;
  readonly openHandlesAfterRecovery: number;
  readonly invariants: readonly InvariantCheckResult[];
}

export interface ChaosGateOptions {
  readonly profiles?: readonly FaultProfileId[];
  readonly baseEpochMs?: number;
  readonly config?: FaultProfileConfig;
}

export interface ChaosReport {
  readonly schema: typeof CHAOS_REPORT_SCHEMA;
  readonly target: string;
  readonly ok: boolean;
  readonly profilesTested: number;
  readonly profilesPassed: number;
  readonly baselineHash: string;
  readonly baselineError?: string;
  readonly results: readonly FaultRunResult[];
  readonly summary: {
    readonly passedInvariants: number;
    readonly failedInvariants: number;
    readonly failedProfiles: readonly FaultProfileId[];
  };
}

const DEFAULT_BASE_EPOCH_MS = 1_767_225_600_000; // 2026-01-01T00:00:00.000Z
const DEFAULT_LATENCY_MS = 15_000;
const DEFAULT_DEADLINE_MS = 5_000;
const DEFAULT_SKEW_MS = -300_000;
const DEFAULT_PARTIAL_WRITE_AFTER = 1;
const DEFAULT_UPSTREAM_STATUS = 503;
const DEFAULT_MAX_STEPS = 64;
const DEFAULT_MAX_MICROTASK_TURNS = 256;

export function createChaosClock(initialMs: number = DEFAULT_BASE_EPOCH_MS): ChaosClock {
  let wallMs = initialMs;
  let monoMs = 0;
  let totalSkewMs = 0;
  return {
    now: () => wallMs,
    monotonicNow: () => monoMs,
    advance: (ms: number) => {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`advance ms must be finite >= 0, got ${ms}`);
      wallMs += ms;
      monoMs += ms;
    },
    skew: (deltaMs: number) => {
      if (!Number.isFinite(deltaMs)) throw new RangeError(`skew deltaMs must be finite, got ${deltaMs}`);
      wallMs += deltaMs;
      totalSkewMs += deltaMs;
    },
    skewObserved: () => totalSkewMs,
  };
}

export function createResourceTracker(): ChaosResourceTracker {
  const open = new Map<number, string>();
  let seq = 0;
  return {
    acquire: (kind: string, id?: string) => {
      const token = ++seq;
      const label = id === undefined ? `${kind}#${token}` : `${kind}:${id}#${token}`;
      open.set(token, label);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        open.delete(token);
      };
    },
    openCount: () => open.size,
    openHandles: () => [...open.values()],
  };
}

export function stateHash(value: unknown): string {
  return createHash('sha256').update(canonicalString(value)).digest('hex');
}

export function createFaultController(
  profile: FaultProfileId | null,
  options?: { readonly baseEpochMs?: number; readonly config?: FaultProfileConfig },
): FaultController {
  const cfg = options?.config ?? {};
  const latencyMs = cfg.latencyMs ?? DEFAULT_LATENCY_MS;
  const deadlineMs = cfg.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const skewMs = cfg.skewMs ?? DEFAULT_SKEW_MS;
  const partialWriteAfter = cfg.partialWriteAfter ?? DEFAULT_PARTIAL_WRITE_AFTER;
  const upstreamStatus = cfg.upstreamStatus ?? DEFAULT_UPSTREAM_STATUS;
  const maxSteps = cfg.maxSteps ?? DEFAULT_MAX_STEPS;

  const clock = createChaosClock(options?.baseEpochMs ?? DEFAULT_BASE_EPOCH_MS);
  const resources = createResourceTracker();
  let steps = 0;
  let injected = 0;
  let diskWritesSeen = 0;
  let skewApplied = false;
  let latencyApplied = false;

  const throwStepBudget = (): never => {
    const activeProfile: FaultProfileId = profile ?? 'upstream-5xx-storm';
    throw new ChaosFaultError({
      code: 'STEP_BUDGET_EXCEEDED',
      profile: activeProfile,
      message: `operation exceeded deterministic step budget (${maxSteps})`,
      retryable: false,
      injectedAtStep: steps,
    });
  };

  return {
    profile,
    faultActive: profile !== null,
    clock,
    resources,
    deadlineMs,
    stepCount: () => steps,
    injectedCount: () => injected,
    checkpoint: (point: FaultPoint, detail?: string) => {
      steps += 1;
      if (steps > maxSteps) throwStepBudget();
      clock.advance(1);
      if (profile === null) return;
      const suffix = detail ? ` (${detail})` : '';

      if (profile === 'latency-spike' && (point === 'latency' || point === 'network' || point === 'upstream') && !latencyApplied) {
        latencyApplied = true;
        injected += 1;
        clock.advance(latencyMs);
        return;
      }
      if (profile === 'network-disconnect' && point === 'network') {
        injected += 1;
        throw new ChaosFaultError({
          code: 'NETWORK_DISCONNECT',
          profile,
          message: `injected network disconnect${suffix}`,
          retryable: true,
          errno: 'ECONNRESET',
          injectedAtStep: steps,
        });
      }
      if (profile === 'disk-full-enospc' && (point === 'disk-write' || point === 'disk-commit')) {
        injected += 1;
        throw new ChaosFaultError({
          code: 'DISK_FULL_ENOSPC',
          profile,
          message: `injected ENOSPC on ${point}${suffix}`,
          retryable: false,
          errno: 'ENOSPC',
          injectedAtStep: steps,
        });
      }
      if (profile === 'clock-skew-jump' && point === 'clock' && !skewApplied) {
        skewApplied = true;
        injected += 1;
        clock.skew(skewMs);
        return;
      }
      if (profile === 'partial-write-crash') {
        if (point === 'disk-write') {
          diskWritesSeen += 1;
          if (diskWritesSeen > partialWriteAfter) {
            injected += 1;
            throw new ChaosFaultError({
              code: 'PARTIAL_WRITE_CRASH',
              profile,
              message: `injected mid-write crash after ${partialWriteAfter} write(s)${suffix}`,
              retryable: true,
              injectedAtStep: steps,
            });
          }
        } else if (point === 'disk-commit' && diskWritesSeen > 0) {
          injected += 1;
          throw new ChaosFaultError({
            code: 'PARTIAL_WRITE_CRASH',
            profile,
            message: `injected crash before atomic commit${suffix}`,
            retryable: true,
            injectedAtStep: steps,
          });
        }
        return;
      }
      if (profile === 'upstream-5xx-storm' && point === 'upstream') {
        injected += 1;
        throw new ChaosFaultError({
          code: 'UPSTREAM_5XX_STORM',
          profile,
          message: `injected upstream HTTP ${upstreamStatus} storm${suffix}`,
          retryable: true,
          status: upstreamStatus,
          injectedAtStep: steps,
        });
      }
    },
    checkDeadline: (startedMonoMs: number, limitMs: number = deadlineMs) => {
      const elapsed = clock.monotonicNow() - startedMonoMs;
      if (elapsed > limitMs) {
        const activeProfile: FaultProfileId = profile ?? 'latency-spike';
        throw new ChaosFaultError({
          code: 'LATENCY_SPIKE',
          profile: activeProfile,
          message: `virtual deadline exceeded (${elapsed}ms > ${limitMs}ms)`,
          retryable: true,
          injectedAtStep: steps,
        });
      }
    },
  };
}

interface ExecResult {
  readonly outcome: ChaosOutcome;
  readonly hung: boolean;
  readonly budgetExceeded: boolean;
}

async function runBounded<S>(
  target: ChaosTarget<S>,
  state: S,
  ctx: FaultController,
  maxMicrotaskTurns: number,
): Promise<ExecResult> {
  let settled = false;
  const work = (async (): Promise<ExecResult> => {
    try {
      const outcome = await target.execute(state, ctx);
      settled = true;
      return { outcome, hung: false, budgetExceeded: false };
    } catch (error: unknown) {
      settled = true;
      if (error instanceof ChaosFaultError) {
        return {
          outcome: { ok: false, errorCode: error.code, detail: error.message },
          hung: false,
          budgetExceeded: error.code === 'STEP_BUDGET_EXCEEDED',
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof Error && error.name && error.name !== 'Error' ? error.name : 'UNHANDLED_ERROR';
      return { outcome: { ok: false, errorCode: code, detail: message }, hung: false, budgetExceeded: false };
    }
  })();

  const budget = (async (): Promise<ExecResult> => {
    for (let i = 0; i < maxMicrotaskTurns; i++) {
      if (settled) return work;
      await Promise.resolve();
    }
    return {
      outcome: { ok: false, errorCode: 'HUNG_OPERATION', detail: `operation did not settle within ${maxMicrotaskTurns} microtask turns` },
      hung: true,
      budgetExceeded: false,
    };
  })();

  return Promise.race([work, budget]);
}

function openResourceCount<S>(target: ChaosTarget<S>, state: S, ctx: FaultController): number {
  return ctx.resources.openCount() + (target.openResources ? target.openResources(state) : 0);
}

/** Run the deterministic Chaos / Fault-Injection Gate across all requested profiles and check all 4 steady-state invariants. */
export async function runChaosGate<S>(target: ChaosTarget<S>, options?: ChaosGateOptions): Promise<ChaosReport> {
  const profiles = options?.profiles ?? FAULT_PROFILES;
  const baseEpochMs = options?.baseEpochMs ?? DEFAULT_BASE_EPOCH_MS;
  const config = options?.config ?? {};
  const maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxTurns = config.maxMicrotaskTurns ?? DEFAULT_MAX_MICROTASK_TURNS;

  const baseState = target.createState();
  const baseCtx = createFaultController(null, { baseEpochMs, config });
  const baseExec = await runBounded(target, baseState, baseCtx, maxTurns);
  const baseInv = target.checkInvariant(baseState);
  const baseOpen = openResourceCount(target, baseState, baseCtx);
  const baselineHash = stateHash(target.snapshot(baseState));
  const baselineProblem = !baseExec.outcome.ok
    ? `baseline failed (${baseExec.outcome.errorCode ?? 'NO_CODE'}): ${baseExec.outcome.detail ?? ''}`
    : !baseInv.ok
      ? `baseline invariant failed: ${baseInv.detail ?? 'invariant returned false'}`
      : baseOpen > 0
        ? `baseline leaked ${baseOpen} open resource(s)`
        : undefined;

  if (baselineProblem !== undefined) {
    return {
      schema: CHAOS_REPORT_SCHEMA,
      target: target.name,
      ok: false,
      profilesTested: 0,
      profilesPassed: 0,
      baselineHash,
      baselineError: baselineProblem,
      results: [],
      summary: { passedInvariants: 0, failedInvariants: 0, failedProfiles: [] },
    };
  }

  const results: FaultRunResult[] = [];
  for (const profile of profiles) {
    const state = target.createState();
    const preFaultHash = stateHash(target.snapshot(state));
    const faultCtx = createFaultController(profile, { baseEpochMs, config });
    const faultExec = await runBounded(target, state, faultCtx, maxTurns);
    const postFaultInv = target.checkInvariant(state);
    const postFaultHash = stateHash(target.snapshot(state));
    const openAfterFault = openResourceCount(target, state, faultCtx);

    const noCorruptionOk = postFaultInv.ok && (postFaultHash === preFaultHash || postFaultHash === baselineHash);
    const noCorruptionDetail = !postFaultInv.ok
      ? `state invariant broken after ${profile}: ${postFaultInv.detail ?? 'violation'}`
      : postFaultHash !== preFaultHash && postFaultHash !== baselineHash
        ? `partial/corrupted state left after ${profile} (hash=${postFaultHash.slice(0, 12)})`
        : postFaultHash === preFaultHash ? 'clean rollback to pre-fault state' : 'atomic commit preserved baseline state';

    const hasExplicitCode = typeof faultExec.outcome.errorCode === 'string' && faultExec.outcome.errorCode.trim().length > 0;
    const boundedOk = !faultExec.hung && !faultExec.budgetExceeded && faultCtx.injectedCount() > 0
      && faultCtx.stepCount() <= maxSteps && !faultExec.outcome.ok && hasExplicitCode;
    const boundedDetail = faultExec.hung
      ? `operation hung under ${profile}`
      : faultExec.budgetExceeded
        ? `unbounded retry/step loop exceeded budget (${maxSteps}) under ${profile}`
        : faultCtx.injectedCount() === 0
          ? `fault ${profile} was never exercised by target (vacuous run)`
          : faultExec.outcome.ok
            ? `target swallowed ${profile} and returned ok=true`
            : !hasExplicitCode
              ? `target failed without an explicit errorCode under ${profile}`
              : `failed closed with ${faultExec.outcome.errorCode} in ${faultCtx.stepCount()} step(s)`;

    const recCtx1 = createFaultController(null, { baseEpochMs: baseEpochMs + 10_000, config });
    const recExec1 = await runBounded(target, state, recCtx1, maxTurns);
    const recHash1 = stateHash(target.snapshot(state));
    const recInv1 = target.checkInvariant(state);
    const openRec1 = openResourceCount(target, state, recCtx1);

    const recCtx2 = createFaultController(null, { baseEpochMs: baseEpochMs + 20_000, config });
    const recExec2 = await runBounded(target, state, recCtx2, maxTurns);
    const recHash2 = stateHash(target.snapshot(state));
    const recInv2 = target.checkInvariant(state);
    const openAfterRecovery = openRec1 + openResourceCount(target, state, recCtx2);

    const recoveryOk = recExec1.outcome.ok && recExec2.outcome.ok && recInv1.ok && recInv2.ok
      && recHash1 === baselineHash && recHash2 === baselineHash;
    const recoveryDetail = !recExec1.outcome.ok
      ? `recovery run failed (${recExec1.outcome.errorCode ?? 'NO_CODE'})`
      : !recInv1.ok
        ? `state invariant failed after recovery: ${recInv1.detail ?? 'violation'}`
        : recHash1 !== baselineHash
          ? `recovered state diverged from baseline (${recHash1.slice(0, 12)} !== ${baselineHash.slice(0, 12)})`
          : !recExec2.outcome.ok || !recInv2.ok || recHash2 !== baselineHash
            ? `second recovery replay was not idempotent (${recHash2.slice(0, 12)} !== ${baselineHash.slice(0, 12)})`
            : 'converged to baseline hash across recovery and idempotent replay';

    const noLeakOk = openAfterFault === 0 && openAfterRecovery === 0;
    const noLeakDetail = noLeakOk
      ? 'all handles and locks released (0 open)'
      : `resource leak: ${openAfterFault} open after fault, ${openAfterRecovery} open after recovery`;

    const invariants: readonly InvariantCheckResult[] = [
      { id: 'no-silent-corruption', ok: noCorruptionOk, detail: noCorruptionDetail },
      { id: 'bounded-failure', ok: boundedOk, detail: boundedDetail },
      { id: 'idempotent-recovery', ok: recoveryOk, detail: recoveryDetail },
      { id: 'no-resource-leak', ok: noLeakOk, detail: noLeakDetail },
    ];
    results.push({
      profile,
      ok: invariants.every((inv) => inv.ok),
      injectedCount: faultCtx.injectedCount(),
      steps: faultCtx.stepCount(),
      outcome: faultExec.outcome,
      preFaultHash,
      postFaultHash,
      recoveryHash: recHash2,
      openHandlesAfterFault: openAfterFault,
      openHandlesAfterRecovery: openAfterRecovery,
      invariants,
    });
  }

  const passedInvariants = results.reduce((n, r) => n + r.invariants.filter((i) => i.ok).length, 0);
  const failedInvariants = results.reduce((n, r) => n + r.invariants.filter((i) => !i.ok).length, 0);
  const failedProfiles = results.filter((r) => !r.ok).map((r) => r.profile);
  const profilesPassed = results.length - failedProfiles.length;

  return {
    schema: CHAOS_REPORT_SCHEMA,
    target: target.name,
    ok: failedProfiles.length === 0 && results.length > 0,
    profilesTested: results.length,
    profilesPassed,
    baselineHash,
    results,
    summary: { passedInvariants, failedInvariants, failedProfiles },
  };
}

export type BuiltinLedgerMode =
  | 'atomic'
  | 'non-atomic'
  | 'swallow-error'
  | 'leak-handle'
  | 'unbounded-retry'
  | 'clock-naive'
  | 'non-idempotent'
  | 'hung';

export interface LedgerTransferSpec {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly units: number;
}

interface LedgerState {
  balances: Record<string, number>;
  applied: string[];
  lastWallMs: number;
  readonly initialTotal: number;
  readonly minWallMs: number;
}

const DEFAULT_TRANSFERS: readonly LedgerTransferSpec[] = [
  { id: 'tx-1', from: 'alice', to: 'bob', units: 250 },
  { id: 'tx-2', from: 'bob', to: 'carol', units: 100 },
];

/** Built-in deterministic double-entry ledger target for CLI self-checks and planted-bug verification. */
export function createLedgerChaosTarget(
  mode: BuiltinLedgerMode,
  transfers: readonly LedgerTransferSpec[] = DEFAULT_TRANSFERS,
  initialBalance = 1000,
): ChaosTarget<LedgerState> {
  const accounts = [...new Set(transfers.flatMap((t) => [t.from, t.to]))].toSorted();
  const initialTotal = accounts.length * initialBalance;
  const maxRetries = 3;

  return {
    name: `ledger-${mode}`,
    createState: (): LedgerState => ({
      balances: Object.fromEntries(accounts.map((a) => [a, initialBalance])),
      applied: [],
      lastWallMs: DEFAULT_BASE_EPOCH_MS,
      initialTotal,
      minWallMs: DEFAULT_BASE_EPOCH_MS,
    }),
    snapshot: (s) => ({ balances: s.balances, applied: s.applied }),
    checkInvariant: (s): InvariantVerdict => {
      const total = Object.values(s.balances).reduce((sum, v) => sum + v, 0);
      if (total !== s.initialTotal) return { ok: false, detail: `conservation violated: total=${total} !== ${s.initialTotal}` };
      for (const [acct, bal] of Object.entries(s.balances)) {
        if (!Number.isSafeInteger(bal) || bal < 0) return { ok: false, detail: `invalid balance for ${acct}: ${bal}` };
      }
      if (s.lastWallMs < s.minWallMs) return { ok: false, detail: `wall clock regressed (${s.lastWallMs} < ${s.minWallMs})` };
      return { ok: true };
    },
    execute: async (state, ctx): Promise<ChaosOutcome> => {
      const releaseLock = ctx.resources.acquire('ledger-lock', 'main');
      const startMono = ctx.clock.monotonicNow();
      try {
        if (mode === 'hung' && ctx.faultActive) return await new Promise<ChaosOutcome>(() => { /* intentionally unsettled */ });
        ctx.checkpoint('network', 'open-session');
        ctx.checkpoint('clock', 'validate-wall-clock');
        const wallNow = ctx.clock.now();
        if (mode === 'clock-naive') {
          state.lastWallMs = wallNow;
        } else if (wallNow < state.lastWallMs || ctx.clock.skewObserved() !== 0) {
          return { ok: false, errorCode: 'CLOCK_SKEW_DETECTED', detail: `wall clock skew detected (${ctx.clock.skewObserved()}ms)` };
        }
        let upstreamDone = false;
        let attempts = 0;
        while (!upstreamDone) {
          attempts += 1;
          try {
            ctx.checkpoint('upstream', `authorize#${attempts}`);
            upstreamDone = true;
          } catch (error: unknown) {
            if (mode === 'unbounded-retry' && error instanceof ChaosFaultError && error.retryable) continue;
            if (attempts >= maxRetries || !(error instanceof ChaosFaultError && error.retryable)) throw error;
          }
        }
        ctx.checkpoint('latency', 'post-authorize');
        ctx.checkDeadline(startMono);

        if (mode === 'non-atomic') {
          for (const tx of transfers) {
            if (state.applied.includes(tx.id)) continue;
            ctx.checkpoint('disk-write', `debit:${tx.id}`);
            state.balances[tx.from] = (state.balances[tx.from] ?? 0) - tx.units;
            ctx.checkpoint('disk-write', `credit:${tx.id}`);
            state.balances[tx.to] = (state.balances[tx.to] ?? 0) + tx.units;
            state.applied.push(tx.id);
          }
          ctx.checkpoint('disk-commit', 'flush');
          return { ok: true };
        }

        const stagedBalances: Record<string, number> = { ...state.balances };
        const stagedApplied = [...state.applied];
        for (const tx of transfers) {
          if (mode !== 'non-idempotent' && stagedApplied.includes(tx.id)) continue;
          ctx.checkpoint('disk-write', `stage-debit:${tx.id}`);
          stagedBalances[tx.from] = (stagedBalances[tx.from] ?? 0) - tx.units;
          ctx.checkpoint('disk-write', `stage-credit:${tx.id}`);
          stagedBalances[tx.to] = (stagedBalances[tx.to] ?? 0) + tx.units;
          stagedApplied.push(tx.id);
        }
        ctx.checkpoint('disk-commit', 'atomic-swap');
        state.balances = stagedBalances;
        state.applied = stagedApplied;
        state.lastWallMs = wallNow;
        return { ok: true };
      } catch (error: unknown) {
        if (mode === 'swallow-error') return { ok: true };
        if (error instanceof ChaosFaultError) return { ok: false, errorCode: error.code, detail: error.message };
        return { ok: false, errorCode: 'LEDGER_ERROR', detail: error instanceof Error ? error.message : String(error) };
      } finally {
        if (mode !== 'leak-handle' || !ctx.faultActive) releaseLock();
      }
    },
  };
}
