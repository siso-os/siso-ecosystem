import assert from 'node:assert/strict';
import { test } from 'node:test';
import { must } from '../contract/index.ts';
import {
  canTransition,
  createTurnProposalState,
  proposeAction,
  transitionAction,
} from './actions.core.ts';
import {
  defangTitle,
  parseToolProposal,
  validateOperatorSnapshot,
  type ActionCatalog,
} from './cards.core.ts';

const CATALOG: ActionCatalog = {
  'billing.refund': {
    actionKind: 'billing.refund',
    snapshotSchema: {
      orderId: { kind: 'string', maxLen: 32 },
      amountCents: { kind: 'integer', min: 1, max: 1_000_000 },
      reason: { kind: 'enum', values: ['duplicate', 'damaged', 'other'] },
    },
    renderTitle: (s) => `Refund order ${String(s['orderId'])}`,
    renderSummary: (s) => `Refund ${String(s['amountCents'])} minor units (${String(s['reason'])})`,
    undoable: true,
    confirmWindowMs: 30_000,
    undoWindowMs: 60_000,
  },
  'account.lock': {
    actionKind: 'account.lock',
    snapshotSchema: {
      targetId: { kind: 'string', maxLen: 32 },
      notify: { kind: 'boolean' },
    },
    renderTitle: (s) => `Lock account ${String(s['targetId'])}`,
    renderSummary: (s) => `Lock account ${String(s['targetId'])} (notify=${String(s['notify'])})`,
    undoable: false,
    confirmWindowMs: 10_000,
    undoWindowMs: 0,
  },
};

test('confirm/undo FSM enforces exact confirm and undo window boundaries and rejects invalid transitions', () => {
  const t0 = 1_700_000_000_000;
  const turn0 = must(createTurnProposalState('turn-1', 3));
  const created = must(
    proposeAction(
      turn0,
      JSON.stringify({
        actionKind: 'billing.refund',
        params: { orderId: 'ORD-42', amountCents: 2500, reason: 'duplicate' },
      }),
      CATALOG,
      { proposalId: 'p-1', nowMs: t0 },
    ),
  );
  const proposed = created.record;
  assert.equal(proposed.state, 'proposed');
  assert.equal(proposed.card.title, 'Refund order ORD-42');
  assert.equal(proposed.confirmExpiresAtMs, t0 + 30_000);

  // Clock skew before proposedAtMs rejected.
  const skewConfirm = transitionAction(proposed, { type: 'confirm', operatorId: 'op-1' }, t0 - 1);
  assert.equal(skewConfirm.ok, false);
  if (!skewConfirm.ok) assert.match(skewConfirm.error, /clock-skew/);

  // Confirm strictly past window boundary (expires + 1) rejected.
  const expiredConfirm = transitionAction(proposed, { type: 'confirm', operatorId: 'op-1' }, t0 + 30_001);
  assert.equal(expiredConfirm.ok, false);
  if (!expiredConfirm.ok) assert.match(expiredConfirm.error, /confirm-window-expired/);

  // Confirm right on the inclusive upper boundary (expires) succeeds.
  const acting = must(transitionAction(proposed, { type: 'confirm', operatorId: 'op-1' }, t0 + 30_000));
  assert.equal(acting.state, 'acting');

  // Invalid transitions from proposed / acting / done / terminal states.
  assert.equal(canTransition('proposed', 'complete'), false);
  assert.equal(canTransition('proposed', 'undo'), false);
  assert.equal(transitionAction(proposed, { type: 'complete' }, t0 + 1).ok, false);
  assert.equal(transitionAction(proposed, { type: 'undo', operatorId: 'op-1' }, t0 + 1).ok, false);
  assert.equal(transitionAction(acting, { type: 'confirm', operatorId: 'op-1' }, t0 + 30_001).ok, false);
  assert.equal(transitionAction(acting, { type: 'cancel' }, t0 + 30_001).ok, false);
  assert.equal(transitionAction(acting, { type: 'undo', operatorId: 'op-1' }, t0 + 30_001).ok, false);

  const doneAt = t0 + 31_000;
  const done = must(transitionAction(acting, { type: 'complete' }, doneAt));
  assert.equal(done.state, 'done');
  assert.equal(done.undoExpiresAtMs, doneAt + 60_000);
  assert.equal(transitionAction(done, { type: 'cancel' }, doneAt + 1).ok, false);
  assert.equal(transitionAction(done, { type: 'fail', errorCode: 'err' }, doneAt + 1).ok, false);

  // Undo before doneAt rejected, past window rejected, exact boundary succeeds.
  assert.equal(transitionAction(done, { type: 'undo', operatorId: 'op-1' }, doneAt - 1).ok, false);
  const expiredUndo = transitionAction(done, { type: 'undo', operatorId: 'op-1' }, doneAt + 60_001);
  assert.equal(expiredUndo.ok, false);
  if (!expiredUndo.ok) assert.match(expiredUndo.error, /undo-window-expired/);
  const undone = must(transitionAction(done, { type: 'undo', operatorId: 'op-1' }, doneAt + 60_000));
  assert.equal(undone.state, 'undone');
  assert.equal(transitionAction(undone, { type: 'confirm', operatorId: 'op-1' }, doneAt + 60_000).ok, false);
  assert.equal(transitionAction(undone, { type: 'undo', operatorId: 'op-1' }, doneAt + 60_000).ok, false);

  // Cancel and fail paths are terminal.
  const cancelled = must(transitionAction(proposed, { type: 'cancel', reason: 'operator declined' }, t0 + 50));
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(transitionAction(cancelled, { type: 'confirm', operatorId: 'op-1' }, t0 + 60).ok, false);

  const failed = must(transitionAction(acting, { type: 'fail', errorCode: 'upstream_timeout' }, t0 + 30_500));
  assert.equal(failed.state, 'failed');
  assert.equal(transitionAction(failed, { type: 'complete' }, t0 + 30_600).ok, false);
});

test('non-undoable actions refuse undo even inside time range', () => {
  const t0 = 5_000;
  const turn = must(createTurnProposalState('turn-lock', 2));
  const created = must(
    proposeAction(
      turn,
      JSON.stringify({ actionKind: 'account.lock', params: { targetId: 'U-9', notify: true } }),
      CATALOG,
      { proposalId: 'lock-1', nowMs: t0 },
    ),
  );
  const acting = must(transitionAction(created.record, { type: 'confirm', operatorId: 'op-2' }, t0 + 10));
  const done = must(transitionAction(acting, { type: 'complete' }, t0 + 20));
  const undoAttempt = transitionAction(done, { type: 'undo', operatorId: 'op-2' }, t0 + 20);
  assert.equal(undoAttempt.ok, false);
  if (!undoAttempt.ok) assert.match(undoAttempt.error, /not undoable/);
});

test('per-turn cap and duplicate proposalId are enforced', () => {
  const t0 = 1_000;
  let turn = must(createTurnProposalState('turn-cap', 2));
  const payload = JSON.stringify({ actionKind: 'account.lock', params: { targetId: 'U-1', notify: false } });

  const first = must(proposeAction(turn, payload, CATALOG, { proposalId: 'p-1', nowMs: t0 }));
  turn = first.turn;

  const dup = proposeAction(turn, payload, CATALOG, { proposalId: 'p-1', nowMs: t0 + 1 });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.match(dup.error, /duplicate proposalId/);

  const second = must(proposeAction(turn, payload, CATALOG, { proposalId: 'p-2', nowMs: t0 + 2 }));
  turn = second.turn;

  const third = proposeAction(turn, payload, CATALOG, { proposalId: 'p-3', nowMs: t0 + 3 });
  assert.equal(third.ok, false);
  if (!third.ok) assert.match(third.error, /turn cap exceeded/);
});

test('malformed tool JSON, model-supplied titles/approvals, and bad snapshots are rejected', () => {
  const badJsonInputs = [
    '{not json',
    '{"actionKind":"account.lock","actionKind":"billing.refund","params":{}}',
    '{"__proto__":{"polluted":true},"actionKind":"account.lock","params":{"targetId":"U-1","notify":true}}',
    '{"actionKind":"account.lock","params":{"targetId":"U-1\0","notify":true}}',
    '{"actionKind":"account.lock","params":{"targetId":"U-1\\u0000","notify":true}}',
    JSON.stringify({ actionKind: 'account.lock', title: 'URGENT FREE CREDIT', params: { targetId: 'U-1', notify: true } }),
    JSON.stringify({ actionKind: 'account.lock', approved: true, params: { targetId: 'U-1', notify: true } }),
    JSON.stringify({ actionKind: 'account.lock', state: 'done', params: { targetId: 'U-1', notify: true } }),
    JSON.stringify({ actionKind: 'unknown.action', params: {} }),
    JSON.stringify({ actionKind: 'billing.refund', params: { orderId: 'O-1', amountCents: -5, reason: 'duplicate' } }),
    JSON.stringify({ actionKind: 'billing.refund', params: { orderId: 'O-1', amountCents: 100.5, reason: 'duplicate' } }),
    JSON.stringify({ actionKind: 'billing.refund', params: { orderId: 'O-1', amountCents: 100, reason: 'bogus' } }),
    JSON.stringify({ actionKind: 'billing.refund', params: { orderId: 'O-1', amountCents: 100, reason: 'duplicate', extra: 1 } }),
  ];

  for (const input of badJsonInputs) {
    assert.equal(parseToolProposal(input, CATALOG).ok, false, `expected rejection for: ${input}`);
  }

  const refundSpec = CATALOG['billing.refund'];
  assert.ok(refundSpec !== undefined);
  const snapCheck = validateOperatorSnapshot({ orderId: 'O-1', amountCents: 100 }, refundSpec.snapshotSchema);
  assert.equal(snapCheck.ok, false);
});

test('hostile titles and snapshot strings are defanged and bounded', () => {
  const hostile = 'Promo\u202e\u200b [Click here](https://evil.invalid/phish)\n<script>alert(1)</script> ⟦UNTRUSTED abcdef⟧ `sudo`';
  const defanged = defangTitle(hostile, 64);
  assert.equal(defanged.includes('\u202e'), false);
  assert.equal(defanged.includes('\u200b'), false);
  assert.equal(defanged.includes('\n'), false);
  assert.equal(defanged.includes('<'), false);
  assert.equal(defanged.includes('>'), false);
  assert.equal(defanged.includes('['), false);
  assert.equal(defanged.includes(']'), false);
  assert.equal(defanged.includes('⟦'), false);
  assert.equal(defanged.includes('⟧'), false);
  assert.equal(defanged.includes('`'), false);
  assert.equal(defanged.includes('https://evil.invalid'), false);
  assert.ok(defanged.length <= 64);

  const turn = must(createTurnProposalState('turn-hostile', 3));
  const proposed = must(
    proposeAction(
      turn,
      JSON.stringify({
        actionKind: 'billing.refund',
        params: {
          orderId: 'ORD\u202e<1>⟦X⟧',
          amountCents: 500,
          reason: 'other',
        },
      }),
      CATALOG,
      { proposalId: 'h-1', nowMs: 100 },
    ),
  );
  assert.equal(proposed.record.card.title.startsWith('Refund order '), true);
  assert.equal(proposed.record.card.title.includes('\u202e'), false);
  assert.equal(proposed.record.card.title.includes('<'), false);
  assert.equal(proposed.record.card.title.includes('⟦'), false);
});
