// "Model tools only propose" confirm/undo finite state machine.
// Pure core (ADR-012 `parts/`): no wall clock, no randomness, no I/O, no external dependencies.
// Every time check uses caller-supplied `nowMs`. Confirm and undo windows are closed intervals [startMs, startMs + windowMs].
import { err, ok, type Parsed } from '../contract/index.ts';
import {
  buildActionCard,
  defangTitle,
  parseToolProposal,
  type ActionCard,
  type ActionCatalog,
} from './cards.core.ts';

export const DEFAULT_MAX_PROPOSALS_PER_TURN = 3;

export const ACTION_STATES = ['proposed', 'acting', 'done', 'cancelled', 'failed', 'undone'] as const;
export type ActionState = (typeof ACTION_STATES)[number];

export type ActionEvent =
  | { readonly type: 'confirm'; readonly operatorId: string }
  | { readonly type: 'cancel'; readonly reason?: string }
  | { readonly type: 'complete' }
  | { readonly type: 'fail'; readonly errorCode: string }
  | { readonly type: 'undo'; readonly operatorId: string };

export interface ActionRecord {
  readonly proposalId: string;
  readonly turnId: string;
  readonly state: ActionState;
  readonly card: ActionCard;
  readonly proposedAtMs: number;
  readonly confirmExpiresAtMs: number;
  readonly undoWindowMs: number;
  readonly actingAtMs?: number;
  readonly doneAtMs?: number;
  readonly undoExpiresAtMs?: number;
  readonly cancelledAtMs?: number;
  readonly failedAtMs?: number;
  readonly undoneAtMs?: number;
  readonly operatorId?: string;
  readonly reason?: string;
  readonly errorCode?: string;
}

export interface TurnProposalState {
  readonly turnId: string;
  readonly maxProposalsPerTurn: number;
  readonly proposals: readonly ActionRecord[];
}

const VALID_TRANSITIONS: Readonly<Record<ActionState, Readonly<Partial<Record<ActionEvent['type'], ActionState>>>>> = {
  proposed: { confirm: 'acting', cancel: 'cancelled' },
  acting: { complete: 'done', fail: 'failed' },
  done: { undo: 'undone' },
  cancelled: {},
  failed: {},
  undone: {},
};

function isValidTimeMs(nowMs: number): boolean {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs >= 0;
}

/** True when `eventType` is structurally legal from `from` (ignoring time windows and undoability flags). */
export function canTransition(from: ActionState, eventType: ActionEvent['type']): boolean {
  return VALID_TRANSITIONS[from][eventType] !== undefined;
}

/** Initialize an immutable per-turn proposal ledger. */
export function createTurnProposalState(
  turnId: string,
  maxProposalsPerTurn: number = DEFAULT_MAX_PROPOSALS_PER_TURN,
): Parsed<TurnProposalState> {
  const safeTurnId = defangTitle(turnId, 64);
  if (safeTurnId === '') return err('turn: turnId must be non-empty');
  if (!Number.isSafeInteger(maxProposalsPerTurn) || maxProposalsPerTurn <= 0) {
    return err('turn: maxProposalsPerTurn must be a positive safe integer');
  }
  return ok(Object.freeze({ turnId: safeTurnId, maxProposalsPerTurn, proposals: Object.freeze([]) }));
}

export interface ProposeOptions {
  readonly proposalId: string;
  readonly nowMs: number;
  /** Optional override for confirm window ms (must be non-negative finite integer). */
  readonly confirmWindowMs?: number;
  /** Optional override for undo window ms (must be non-negative finite integer). */
  readonly undoWindowMs?: number;
}

/**
 * Parse a model tool proposal JSON string, enforce the per-turn proposal cap, validate the operator snapshot,
 * build a system-worded card, and append a new `proposed` record to the immutable turn state.
 */
export function proposeAction(
  turn: TurnProposalState,
  rawProposalJson: unknown,
  catalog: ActionCatalog,
  options: ProposeOptions,
): Parsed<{ readonly turn: TurnProposalState; readonly record: ActionRecord }> {
  if (!isValidTimeMs(options.nowMs)) return err('propose: nowMs must be a non-negative finite number');
  const proposalId = defangTitle(options.proposalId, 64);
  if (proposalId === '') return err('propose: proposalId must be non-empty');
  if (turn.proposals.length >= turn.maxProposalsPerTurn) {
    return err(`propose: turn cap exceeded (max ${turn.maxProposalsPerTurn})`);
  }
  if (turn.proposals.some((p) => p.proposalId === proposalId)) {
    return err(`propose: duplicate proposalId "${proposalId}"`);
  }

  const parsed = parseToolProposal(rawProposalJson, catalog);
  if (!parsed.ok) return parsed;
  const spec = catalog[parsed.value.actionKind];
  if (spec === undefined) return err(`propose: unknown actionKind "${parsed.value.actionKind}"`);

  const confirmWindowMs = options.confirmWindowMs ?? spec.confirmWindowMs;
  const undoWindowMs = options.undoWindowMs ?? spec.undoWindowMs;
  if (!Number.isSafeInteger(confirmWindowMs) || confirmWindowMs < 0) {
    return err('propose: confirmWindowMs must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(undoWindowMs) || undoWindowMs < 0) {
    return err('propose: undoWindowMs must be a non-negative safe integer');
  }

  const card = buildActionCard(parsed.value, spec);
  if (!card.ok) return card;

  const record: ActionRecord = Object.freeze({
    proposalId,
    turnId: turn.turnId,
    state: 'proposed',
    card: card.value,
    proposedAtMs: options.nowMs,
    confirmExpiresAtMs: options.nowMs + confirmWindowMs,
    undoWindowMs,
  });
  const nextTurn: TurnProposalState = Object.freeze({
    turnId: turn.turnId,
    maxProposalsPerTurn: turn.maxProposalsPerTurn,
    proposals: Object.freeze([...turn.proposals, record]),
  });
  return ok({ turn: nextTurn, record });
}

/**
 * Advance an action record according to the strict confirm/undo FSM:
 *   proposed -> acting (confirm within [proposedAtMs, confirmExpiresAtMs])
 *   proposed -> cancelled (cancel)
 *   acting -> done (complete, arms undo window [doneAtMs, doneAtMs + undoWindowMs] if undoable)
 *   acting -> failed (fail)
 *   done -> undone (undo when undoable and within [doneAtMs, undoExpiresAtMs])
 */
export function transitionAction(record: ActionRecord, event: ActionEvent, nowMs: number): Parsed<ActionRecord> {
  if (!isValidTimeMs(nowMs)) return err('fsm: nowMs must be a non-negative finite number');
  const nextState = VALID_TRANSITIONS[record.state][event.type];
  if (nextState === undefined) {
    return err(`fsm: invalid transition from "${record.state}" on "${event.type}"`);
  }

  switch (event.type) {
    case 'confirm': {
      const op = defangTitle(event.operatorId, 64);
      if (op === '') return err('fsm: operatorId must be non-empty');
      if (nowMs < record.proposedAtMs) return err('fsm: clock-skew before proposedAtMs');
      if (nowMs > record.confirmExpiresAtMs) return err('fsm: confirm-window-expired');
      return ok(
        Object.freeze({
          ...record,
          state: 'acting',
          actingAtMs: nowMs,
          operatorId: op,
        }),
      );
    }
    case 'cancel': {
      if (nowMs < record.proposedAtMs) return err('fsm: clock-skew before proposedAtMs');
      const reason = event.reason !== undefined ? defangTitle(event.reason, 120) : undefined;
      return ok(
        Object.freeze({
          ...record,
          state: 'cancelled',
          cancelledAtMs: nowMs,
          ...(reason !== undefined && reason !== '' ? { reason } : {}),
        }),
      );
    }
    case 'complete': {
      const actingAt = record.actingAtMs ?? record.proposedAtMs;
      if (nowMs < actingAt) return err('fsm: clock-skew before actingAtMs');
      const undoExpiresAtMs = record.card.undoable ? nowMs + record.undoWindowMs : undefined;
      return ok(
        Object.freeze({
          ...record,
          state: 'done',
          doneAtMs: nowMs,
          ...(undoExpiresAtMs !== undefined ? { undoExpiresAtMs } : {}),
        }),
      );
    }
    case 'fail': {
      const actingAt = record.actingAtMs ?? record.proposedAtMs;
      if (nowMs < actingAt) return err('fsm: clock-skew before actingAtMs');
      const errorCode = defangTitle(event.errorCode, 64);
      if (errorCode === '') return err('fsm: errorCode must be non-empty');
      return ok(
        Object.freeze({
          ...record,
          state: 'failed',
          failedAtMs: nowMs,
          errorCode,
        }),
      );
    }
    case 'undo': {
      if (!record.card.undoable || record.doneAtMs === undefined || record.undoExpiresAtMs === undefined) {
        return err('fsm: action is not undoable');
      }
      const op = defangTitle(event.operatorId, 64);
      if (op === '') return err('fsm: operatorId must be non-empty');
      if (nowMs < record.doneAtMs) return err('fsm: clock-skew before doneAtMs');
      if (nowMs > record.undoExpiresAtMs) return err('fsm: undo-window-expired');
      return ok(
        Object.freeze({
          ...record,
          state: 'undone',
          undoneAtMs: nowMs,
          operatorId: op,
        }),
      );
    }
    default: {
      const exhaustive: never = event;
      return err(`fsm: unknown event ${String(exhaustive)}`);
    }
  }
}
