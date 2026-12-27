// SPDX-License-Identifier: MIT
// Algebraic trace minimizer tests: ddmin + simplify(op) + merge(a, b) + exhaustive small-subset
// pass to fixed point, plus planted-bug proofs showing disabling simplify, merge, or exhaustive
// leaves traces un-minimized.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXHAUSTIVE_UP_TO, minimizeTrace, prefixTo } from './minimize.ts';

type NetFault = 'clean' | 'delay' | 'partition';
type ProtoOp =
  | { readonly kind: 'grant'; readonly token: string; readonly fault: NetFault }
  | { readonly kind: 'revoke'; readonly token: string; readonly fault: NetFault }
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'read'; readonly token: string; readonly fault: NetFault }
  | { readonly kind: 'toggle'; readonly key: string }
  | { readonly kind: 'noise'; readonly tag: string };

const LEASE_TTL_MS = 100;

/**
 * Synthetic protocol evaluator with a planted cache-staleness fault:
 * a granted token that is revoked, waits >= 100ms, and is then read while `guardEnabled` is true
 * reproduces the failure (regardless of network fault labels or extra noise ops).
 */
function reproducesStaleRead(trace: readonly ProtoOp[]): boolean {
  let granted = false;
  let revoked = false;
  let waitedSinceRevoke = 0;
  let guardEnabled = true;

  for (const op of trace) {
    switch (op.kind) {
      case 'grant':
        if (op.token === 't1') granted = true;
        break;
      case 'revoke':
        if (op.token === 't1' && granted) {
          revoked = true;
          waitedSinceRevoke = 0;
        }
        break;
      case 'wait':
        if (revoked) waitedSinceRevoke += op.ms;
        break;
      case 'toggle':
        if (op.key === 'guard') guardEnabled = !guardEnabled;
        break;
      case 'read':
        if (op.token === 't1' && granted && revoked && guardEnabled && waitedSinceRevoke >= LEASE_TTL_MS) {
          return true;
        }
        break;
      case 'noise':
        break;
      default:
        break;
    }
  }
  return false;
}

function simplifyProtoOp(op: ProtoOp): readonly ProtoOp[] {
  if (op.kind === 'wait') {
    const out: ProtoOp[] = [];
    if (op.ms > LEASE_TTL_MS) out.push({ kind: 'wait', ms: LEASE_TTL_MS });
    const half = Math.floor(op.ms / 2);
    if (half >= 1 && half !== op.ms) out.push({ kind: 'wait', ms: half });
    if (op.ms > 1) out.push({ kind: 'wait', ms: 1 });
    return out;
  }
  if ((op.kind === 'grant' || op.kind === 'revoke' || op.kind === 'read') && op.fault !== 'clean') {
    return [{ ...op, fault: 'clean' }];
  }
  return [];
}

function mergeProtoOps(a: ProtoOp, b: ProtoOp): ProtoOp | null {
  if (a.kind === 'wait' && b.kind === 'wait') {
    return { kind: 'wait', ms: a.ms + b.ms };
  }
  return null;
}

/** 20-op synthetic failing trace requiring ddmin + simplify + merge to hit the exact 4-op trigger. */
function buildTwentyOpFaultTrace(): readonly ProtoOp[] {
  return [
    { kind: 'noise', tag: 'n0' },
    { kind: 'grant', token: 't2', fault: 'partition' },
    { kind: 'noise', tag: 'n1' },
    { kind: 'grant', token: 't1', fault: 'partition' },
    { kind: 'noise', tag: 'n2' },
    { kind: 'wait', ms: 45 },
    { kind: 'noise', tag: 'n3' },
    { kind: 'revoke', token: 't1', fault: 'delay' },
    { kind: 'noise', tag: 'n4' },
    { kind: 'wait', ms: 30 },
    { kind: 'noise', tag: 'n5' },
    { kind: 'wait', ms: 30 },
    { kind: 'noise', tag: 'n6' },
    { kind: 'wait', ms: 30 },
    { kind: 'noise', tag: 'n7' },
    { kind: 'wait', ms: 35 },
    { kind: 'noise', tag: 'n8' },
    { kind: 'read', token: 't2', fault: 'partition' },
    { kind: 'read', token: 't1', fault: 'partition' },
    { kind: 'noise', tag: 'n9' },
  ];
}

const EXPECTED_MINIMAL_4: readonly ProtoOp[] = [
  { kind: 'grant', token: 't1', fault: 'clean' },
  { kind: 'revoke', token: 't1', fault: 'clean' },
  { kind: 'wait', ms: 100 },
  { kind: 'read', token: 't1', fault: 'clean' },
];

describe('minimizeTrace algebraic trace minimizer', () => {
  it('shrinks a 20-op multi-fault trace via ddmin + simplify + merge to the exact 4-op minimal trigger', () => {
    const trace = buildTwentyOpFaultTrace();
    assert.equal(trace.length, 20);
    assert.equal(reproducesStaleRead(trace), true);

    const res = minimizeTrace(trace, reproducesStaleRead, {
      simplify: simplifyProtoOp,
      merge: mergeProtoOps,
    });

    assert.deepEqual(res.ops, EXPECTED_MINIMAL_4);
    assert.equal(reproducesStaleRead(res.ops), true);
    assert.equal(res.metrics.originalLength, 20);
    assert.equal(res.metrics.finalLength, 4);
    assert.equal(res.metrics.removed, 16);
    assert.ok(res.metrics.ddminReductions > 0, 'expected ddmin to remove noise ops');
    assert.ok(res.metrics.simplifySteps > 0, 'expected simplify to clean fault labels and wait duration');
    assert.ok(res.metrics.mergeSteps > 0, 'expected merge to coalesce split waits');
    assert.equal(res.metrics.exhaustive, true);
    assert.equal(res.metrics.budgetExhausted, false);

    // Deterministic repeatability.
    const again = minimizeTrace(trace, reproducesStaleRead, {
      simplify: simplifyProtoOp,
      merge: mergeProtoOps,
    });
    assert.deepEqual(again, res);
  });

  it('PLANTED BUG: disabling simplify leaves fault labels and bloated wait duration un-minimized', () => {
    const trace = buildTwentyOpFaultTrace();
    const withoutSimplify = minimizeTrace(trace, reproducesStaleRead, {
      merge: mergeProtoOps,
    });

    assert.equal(reproducesStaleRead(withoutSimplify.ops), true);
    assert.equal(withoutSimplify.metrics.simplifySteps, 0);
    // Without simplify, fault labels stay 'partition'/'delay' and wait stays 125ms instead of 100ms.
    assert.throws(() => {
      assert.deepEqual(withoutSimplify.ops, EXPECTED_MINIMAL_4);
    });
    const waitOp = withoutSimplify.ops.find((op) => op.kind === 'wait');
    assert.ok(waitOp && waitOp.kind === 'wait' && waitOp.ms > LEASE_TTL_MS);
  });

  it('PLANTED BUG: disabling merge leaves split wait ops un-coalesced and fails minimal-length check', () => {
    const trace = buildTwentyOpFaultTrace();
    const withoutMerge = minimizeTrace(trace, reproducesStaleRead, {
      simplify: simplifyProtoOp,
    });

    assert.equal(reproducesStaleRead(withoutMerge.ops), true);
    assert.equal(withoutMerge.metrics.mergeSteps, 0);
    // Four wait steps (30+30+30+35 = 125; dropping any 30 leaves 95 < 100) cannot shrink to 4 ops total!
    assert.ok(withoutMerge.ops.length >= 7, `expected >= 7 ops without merge, got ${withoutMerge.ops.length}`);
    assert.throws(() => {
      assert.equal(withoutMerge.ops.length, EXPECTED_MINIMAL_4.length);
    });
  });

  it('exhaustive small-subset pass (<= 12 ops) drops co-dependent pairs and re-enters merge + simplify to fixed point', () => {
    // Two cancelling toggle ops sit between two wait(60) ops:
    // - Dropping either toggle alone flips guardEnabled to false -> trace stops failing (1-minimal ddmin stuck!)
    // - Exhaustive subset pass drops BOTH toggles at once -> wait(60), wait(60) become adjacent!
    // - Next fixpoint round merges wait(60)+wait(60) -> wait(120) and simplifies wait(120) -> wait(100)!
    const trace: readonly ProtoOp[] = [
      { kind: 'grant', token: 't1', fault: 'partition' },
      { kind: 'revoke', token: 't1', fault: 'delay' },
      { kind: 'wait', ms: 60 },
      { kind: 'toggle', key: 'guard' },
      { kind: 'toggle', key: 'guard' },
      { kind: 'wait', ms: 60 },
      { kind: 'read', token: 't1', fault: 'partition' },
    ];
    assert.ok(trace.length <= EXHAUSTIVE_UP_TO);
    assert.equal(reproducesStaleRead(trace), true);

    const full = minimizeTrace(trace, reproducesStaleRead, {
      simplify: simplifyProtoOp,
      merge: mergeProtoOps,
    });
    assert.deepEqual(full.ops, EXPECTED_MINIMAL_4);
    assert.ok(full.metrics.exhaustiveReductions >= 1, 'exhaustive stage must remove co-dependent toggle pair');
    assert.ok(full.metrics.mergeSteps >= 1, 'fixpoint re-entry must merge newly adjacent waits');
    assert.equal(full.metrics.exhaustive, true);

    // Planted control: disabling exhaustive leaves both toggles and both waits stuck!
    const noExhaustive = minimizeTrace(trace, reproducesStaleRead, {
      simplify: simplifyProtoOp,
      merge: mergeProtoOps,
      exhaustiveUpTo: 0,
    });
    assert.equal(noExhaustive.metrics.exhaustive, false);
    assert.equal(noExhaustive.ops.length, 7);
    assert.throws(() => {
      assert.deepEqual(noExhaustive.ops, EXPECTED_MINIMAL_4);
    });
  });

  it('handles 12-op exhaustive boundary, empty-failing traces, prefixTo, tight budgets, and invalid inputs', () => {
    assert.equal(EXHAUSTIVE_UP_TO, 12);

    // Exact 12-op trace with a co-dependent pair inside 10 other required steps? Use 2 cancelling pairs + 8 wait(15)s ->
    // simpler: 12 ops where only indices 0 and 11 are needed (via exhaustive when ddmin cannot drop singly).
    // Predicate: even number of 'x' ops AND contains both 'a' and 'b'.
    const twelve = ['a', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'b'];
    assert.equal(twelve.length, 12);
    const evenXsWithAB = (xs: readonly string[]): boolean => {
      const xCount = xs.filter((s) => s === 'x').length;
      return xCount % 2 === 0 && xs.includes('a') && xs.includes('b');
    };
    const res12 = minimizeTrace(twelve, evenXsWithAB);
    assert.deepEqual(res12.ops, ['a', 'b']);
    assert.equal(res12.metrics.exhaustive, true);

    // Empty trace already fails.
    const emptyFail = minimizeTrace(['a', 'b', 'c'], () => true);
    assert.deepEqual(emptyFail.ops, []);
    assert.equal(emptyFail.metrics.exhaustive, true);

    // Empty input that fails.
    const emptyInput = minimizeTrace<string>([], () => true);
    assert.deepEqual(emptyInput.ops, []);
    assert.equal(emptyInput.metrics.tries, 1);

    // Tight budget halts cleanly and preserves a failing trace.
    const trace = buildTwentyOpFaultTrace();
    const tight = minimizeTrace(trace, reproducesStaleRead, {
      simplify: simplifyProtoOp,
      merge: mergeProtoOps,
      budget: 5,
    });
    assert.equal(reproducesStaleRead(tight.ops), true);
    assert.equal(tight.metrics.budgetExhausted, true);
    assert.equal(tight.metrics.tries, 5);
    assert.equal(tight.metrics.exhaustive, false);

    // prefixTo slices inclusively up to failAt and validates integer failAt.
    assert.deepEqual(prefixTo(['a', 'b', 'c', 'd'], 1), ['a', 'b']);
    assert.deepEqual(prefixTo(['a', 'b'], 99), ['a', 'b']);
    assert.deepEqual(prefixTo(['a', 'b'], -1), []);
    assert.throws(() => prefixTo(['a'], Number.NaN), RangeError);

    // Non-failing input and out-of-range options throw RangeError.
    assert.throws(() => minimizeTrace(['a'], () => false), RangeError);
    assert.throws(() => minimizeTrace(['a'], () => true, { budget: 0 }), RangeError);
    assert.throws(() => minimizeTrace(['a'], () => true, { maxRounds: 0 }), RangeError);
    assert.throws(() => minimizeTrace(['a'], () => true, { exhaustiveUpTo: 21 }), RangeError);
  });
});
