// Planted-bug regression suite for Chaos / Fault-Injection Gate (packages/truth/fault-injection.ts).
// Proves every steady-state invariant catches real failure classes across all 6 deterministic fault profiles,
// while a proper atomic fail-closed handler passes 6/6 profiles (24/24 invariants) with zero real timers.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHAOS_REPORT_SCHEMA,
  ChaosFaultError,
  FAULT_PROFILES,
  createChaosClock,
  createFaultController,
  createLedgerChaosTarget,
  createResourceTracker,
  runChaosGate,
  stateHash,
  type ChaosOutcome,
  type ChaosTarget,
  type FaultProfileId,
  type FaultRunResult,
} from './fault-injection.ts';

function byProfile(results: readonly FaultRunResult[], profile: FaultProfileId): FaultRunResult {
  const found = results.find((r) => r.profile === profile);
  assert.ok(found !== undefined, `missing result for profile ${profile}`);
  return found;
}

function invariantOk(run: FaultRunResult, id: string): boolean {
  const found = run.invariants.find((i) => i.id === id);
  assert.ok(found !== undefined, `missing invariant ${id}`);
  return found.ok;
}

describe('fault-injection: Chaos / Fault-Injection Gate (OS #6)', () => {
  it('1. proper atomic fail-closed handler PASSES all 6 fault profiles and all 24 steady-state invariants', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('atomic'));
    assert.equal(report.schema, CHAOS_REPORT_SCHEMA);
    assert.equal(report.ok, true);
    assert.equal(report.profilesTested, 6);
    assert.equal(report.profilesPassed, 6);
    assert.equal(report.summary.passedInvariants, 24);
    assert.equal(report.summary.failedInvariants, 0);
    assert.deepEqual(report.summary.failedProfiles, []);
    for (const profile of FAULT_PROFILES) {
      const r = byProfile(report.results, profile);
      assert.equal(r.ok, true, `${profile} should pass`);
      assert.ok(r.injectedCount >= 1, `${profile} must actually inject a fault`);
      assert.equal(r.openHandlesAfterFault, 0);
      assert.equal(r.openHandlesAfterRecovery, 0);
      assert.equal(r.postFaultHash, r.preFaultHash);
      assert.equal(r.recoveryHash, report.baselineHash);
    }
  });

  it('2. deterministic repeatability: identical byte-for-byte JSON reports across back-to-back runs', async () => {
    const first = await runChaosGate(createLedgerChaosTarget('atomic'));
    const second = await runChaosGate(createLedgerChaosTarget('atomic'));
    assert.equal(JSON.stringify(first), JSON.stringify(second));
  });

  it('3. planted bug (partial-write-crash): naive non-atomic handler FAILS no-silent-corruption and idempotent-recovery', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('non-atomic'), { profiles: ['partial-write-crash'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'partial-write-crash');
    assert.equal(run.ok, false);
    assert.equal(invariantOk(run, 'no-silent-corruption'), false);
    assert.equal(invariantOk(run, 'idempotent-recovery'), false);
    assert.equal(run.outcome.errorCode, 'PARTIAL_WRITE_CRASH');
  });

  it('4. planted bug (disk-full-enospc): non-atomic writer mutating before ENOSPC FAILS no-silent-corruption', async () => {
    interface DiskState { writtenChunks: number; committed: boolean; expectedChunks: number }
    const naiveDisk: ChaosTarget<DiskState> = {
      name: 'naive-disk-enospc',
      createState: () => ({ writtenChunks: 0, committed: false, expectedChunks: 2 }),
      snapshot: (s) => ({ writtenChunks: s.writtenChunks, committed: s.committed }),
      checkInvariant: (s) => ({
        ok: (s.writtenChunks === 0 && !s.committed) || (s.writtenChunks === s.expectedChunks && s.committed),
        detail: `torn disk state: chunks=${s.writtenChunks}, committed=${String(s.committed)}`,
      }),
      execute: (s, ctx): ChaosOutcome => {
        if (s.committed) return { ok: true };
        s.writtenChunks = 1; // mutates directly before checking ENOSPC
        ctx.checkpoint('disk-write', 'chunk-2');
        s.writtenChunks = 2;
        ctx.checkpoint('disk-commit', 'fsync');
        s.committed = true;
        return { ok: true };
      },
    };
    const report = await runChaosGate(naiveDisk, { profiles: ['disk-full-enospc'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'disk-full-enospc');
    assert.equal(invariantOk(run, 'no-silent-corruption'), false);
    assert.equal(run.outcome.errorCode, 'DISK_FULL_ENOSPC');
  });

  it('5. planted bug (network-disconnect): non-atomic handler mutating before disconnect FAILS no-silent-corruption', async () => {
    interface OrderState { reserved: number; confirmed: number }
    const naiveNet: ChaosTarget<OrderState> = {
      name: 'naive-network-disconnect',
      createState: () => ({ reserved: 0, confirmed: 0 }),
      snapshot: (s) => ({ ...s }),
      checkInvariant: (s) => ({ ok: s.reserved === s.confirmed, detail: `reserved=${s.reserved} !== confirmed=${s.confirmed}` }),
      execute: (s, ctx): ChaosOutcome => {
        if (s.confirmed === 1) return { ok: true };
        s.reserved += 1; // leaks uncommitted reservation before network call
        ctx.checkpoint('network', 'confirm-remote');
        s.confirmed += 1;
        return { ok: true };
      },
    };
    const report = await runChaosGate(naiveNet, { profiles: ['network-disconnect'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'network-disconnect');
    assert.equal(invariantOk(run, 'no-silent-corruption'), false);
    assert.equal(invariantOk(run, 'idempotent-recovery'), false);
    assert.equal(run.outcome.errorCode, 'NETWORK_DISCONNECT');
  });

  it('6. planted bug (clock-skew-jump): clock-naive handler FAILS no-silent-corruption and bounded-failure', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('clock-naive'), { profiles: ['clock-skew-jump'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'clock-skew-jump');
    assert.equal(invariantOk(run, 'no-silent-corruption'), false);
    assert.equal(invariantOk(run, 'bounded-failure'), false);
  });

  it('7. planted bug (latency-spike): handler ignoring virtual deadline FAILS bounded-failure', async () => {
    interface SimpleState { done: boolean }
    const noDeadline: ChaosTarget<SimpleState> = {
      name: 'ignore-deadline',
      createState: () => ({ done: false }),
      snapshot: (s) => ({ done: s.done }),
      checkInvariant: () => ({ ok: true }),
      execute: (s, ctx): ChaosOutcome => {
        ctx.checkpoint('latency', 'slow-rpc');
        // Never calls ctx.checkDeadline(...) and reports ok: true despite 15s spike!
        s.done = true;
        return { ok: true };
      },
    };
    const report = await runChaosGate(noDeadline, { profiles: ['latency-spike'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'latency-spike');
    assert.equal(invariantOk(run, 'bounded-failure'), false);
  });

  it('8. planted bug (swallow-error): handler catching faults and returning ok=true FAILS bounded-failure', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('swallow-error'), {
      profiles: ['network-disconnect', 'disk-full-enospc', 'partial-write-crash', 'upstream-5xx-storm', 'latency-spike'],
    });
    assert.equal(report.ok, false);
    assert.equal(report.profilesPassed, 0);
    for (const run of report.results) {
      assert.equal(invariantOk(run, 'bounded-failure'), false, `${run.profile} must reject swallowed error`);
    }
  });

  it('9. planted bug (missing errorCode): handler failing with blank errorCode FAILS bounded-failure', async () => {
    const blankCode: ChaosTarget<{ ok: boolean }> = {
      name: 'blank-error-code',
      createState: () => ({ ok: false }),
      snapshot: (s) => ({ ...s }),
      checkInvariant: () => ({ ok: true }),
      execute: (s, ctx): ChaosOutcome => {
        try {
          ctx.checkpoint('network', 'call');
          s.ok = true;
          return { ok: true };
        } catch {
          return { ok: false, errorCode: '   ' };
        }
      },
    };
    const report = await runChaosGate(blankCode, { profiles: ['network-disconnect'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'network-disconnect');
    assert.equal(invariantOk(run, 'bounded-failure'), false);
  });

  it('10. planted bug (upstream-5xx-storm): unbounded retry loop hits STEP_BUDGET_EXCEEDED and FAILS bounded-failure', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('unbounded-retry'), {
      profiles: ['upstream-5xx-storm'],
      config: { maxSteps: 20 },
    });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'upstream-5xx-storm');
    assert.equal(invariantOk(run, 'bounded-failure'), false);
    assert.equal(run.outcome.errorCode, 'STEP_BUDGET_EXCEEDED');
  });

  it('11. planted bug (hung operation): unresolved Promise caught deterministically with zero real timers', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('hung'), {
      profiles: ['network-disconnect'],
      config: { maxMicrotaskTurns: 16 },
    });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'network-disconnect');
    assert.equal(invariantOk(run, 'bounded-failure'), false);
    assert.equal(run.outcome.errorCode, 'HUNG_OPERATION');
    assert.equal(invariantOk(run, 'no-resource-leak'), false);
  });

  it('12. planted bug (resource leak via tracker): unclosed lock on fault FAILS no-resource-leak across all 6 profiles', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('leak-handle'));
    assert.equal(report.ok, false);
    assert.equal(report.profilesPassed, 0);
    for (const run of report.results) {
      assert.equal(invariantOk(run, 'no-resource-leak'), false, `${run.profile} must catch leaked lock`);
      assert.ok(run.openHandlesAfterFault >= 1);
    }
  });

  it('13. planted bug (resource leak via target openResources hook): internal handle leak FAILS no-resource-leak', async () => {
    interface PoolState { done: boolean; openFds: number }
    const fdLeak: ChaosTarget<PoolState> = {
      name: 'internal-fd-leak',
      createState: () => ({ done: false, openFds: 0 }),
      snapshot: (s) => ({ done: s.done }),
      checkInvariant: () => ({ ok: true }),
      openResources: (s) => s.openFds,
      execute: (s, ctx): ChaosOutcome => {
        s.openFds += 1;
        ctx.checkpoint('disk-write', 'write');
        s.done = true;
        s.openFds -= 1; // skipped when checkpoint throws
        return { ok: true };
      },
    };
    const report = await runChaosGate(fdLeak, { profiles: ['disk-full-enospc'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'disk-full-enospc');
    assert.equal(invariantOk(run, 'no-resource-leak'), false);
    assert.equal(run.openHandlesAfterFault, 1);
  });

  it('14. planted bug (non-idempotent recovery): double-applying transfer on replay FAILS idempotent-recovery', async () => {
    const report = await runChaosGate(createLedgerChaosTarget('non-idempotent'), { profiles: ['network-disconnect'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'network-disconnect');
    assert.equal(invariantOk(run, 'no-silent-corruption'), true);
    assert.equal(invariantOk(run, 'bounded-failure'), true);
    assert.equal(invariantOk(run, 'idempotent-recovery'), false);
  });

  it('15. planted bug (poisoned state blocking recovery): dirty poison flag FAILS idempotent-recovery', async () => {
    interface PoisonState { committed: boolean; poisoned: boolean }
    const poisoned: ChaosTarget<PoisonState> = {
      name: 'poisoned-recovery',
      createState: () => ({ committed: false, poisoned: false }),
      snapshot: (s) => ({ committed: s.committed }),
      checkInvariant: () => ({ ok: true }),
      execute: (s, ctx): ChaosOutcome => {
        if (s.poisoned) return { ok: false, errorCode: 'STUCK_POISONED' };
        try {
          ctx.checkpoint('upstream', 'sync');
          s.committed = true;
          return { ok: true };
        } catch (error: unknown) {
          s.poisoned = true;
          return { ok: false, errorCode: error instanceof ChaosFaultError ? error.code : 'ERR' };
        }
      },
    };
    const report = await runChaosGate(poisoned, { profiles: ['upstream-5xx-storm'] });
    assert.equal(report.ok, false);
    const run = byProfile(report.results, 'upstream-5xx-storm');
    assert.equal(invariantOk(run, 'idempotent-recovery'), false);
  });

  it('16. planted bug (vacuous target): handler that never hits fault point FAILS bounded-failure', async () => {
    const vacuous: ChaosTarget<{ ran: boolean }> = {
      name: 'vacuous-noop',
      createState: () => ({ ran: false }),
      snapshot: (s) => ({ ran: s.ran }),
      checkInvariant: () => ({ ok: true }),
      execute: (s): ChaosOutcome => {
        s.ran = true;
        return { ok: true };
      },
    };
    const report = await runChaosGate(vacuous, { profiles: ['network-disconnect', 'disk-full-enospc'] });
    assert.equal(report.ok, false);
    for (const run of report.results) {
      assert.equal(run.injectedCount, 0);
      assert.equal(invariantOk(run, 'bounded-failure'), false);
    }
  });

  it('17. broken baseline fails closed with baselineError and runs zero fault profiles', async () => {
    const broken: ChaosTarget<{ x: number }> = {
      name: 'broken-baseline',
      createState: () => ({ x: 0 }),
      snapshot: (s) => ({ x: s.x }),
      checkInvariant: () => ({ ok: false, detail: 'initial invariant broken' }),
      execute: (s): ChaosOutcome => { s.x = 1; return { ok: true }; },
    };
    const report = await runChaosGate(broken);
    assert.equal(report.ok, false);
    assert.equal(report.profilesTested, 0);
    assert.match(report.baselineError ?? '', /baseline invariant failed/);
  });

  it('18. virtual clock, resource tracker, fault controller, and canonical stateHash laws hold', () => {
    const clock = createChaosClock(1_000_000);
    assert.equal(clock.now(), 1_000_000);
    assert.equal(clock.monotonicNow(), 0);
    clock.advance(250);
    assert.equal(clock.now(), 1_000_250);
    assert.equal(clock.monotonicNow(), 250);
    clock.skew(-500_000);
    assert.equal(clock.now(), 500_250);
    assert.equal(clock.monotonicNow(), 250); // monotonic clock never goes backward
    assert.equal(clock.skewObserved(), -500_000);
    assert.throws(() => clock.advance(-1), RangeError);
    assert.throws(() => clock.skew(Number.NaN), RangeError);

    const tracker = createResourceTracker();
    const rel = tracker.acquire('lock', 'alpha');
    assert.equal(tracker.openCount(), 1);
    assert.deepEqual(tracker.openHandles(), ['lock:alpha#1']);
    rel();
    rel(); // idempotent release
    assert.equal(tracker.openCount(), 0);

    const ctrl = createFaultController('upstream-5xx-storm', { config: { upstreamStatus: 502 } });
    assert.throws(
      () => ctrl.checkpoint('upstream', 'pay'),
      (err: unknown) => err instanceof ChaosFaultError && err.code === 'UPSTREAM_5XX_STORM' && err.status === 502,
    );

    assert.equal(stateHash({ b: 2, a: 1 }), stateHash({ a: 1, b: 2 }));
    assert.notEqual(stateHash({ a: 1 }), stateHash({ a: 2 }));
  });
});
