// Keep strangers' words from steering a model, and a model's answer from telling what it should not.
//   buildTurn(...)   your instructions, the question, then the strangers' words, fenced
//   release(...)     the model's whole answer, or your own sentence in its place
import { randomBytes } from 'node:crypto';
import { invariant } from '../contract/index.ts';
import type { Nonce } from './fence.core.ts';
import { parseNonce } from './fence.core.ts';

export { buildTurn, detectInjection, fence, fenceClose, fenceLine, fenceOpen, fenceRules, inert, LIMITS, parseNonce, TYPED } from './fence.core.ts';
export type { FenceLimits, Flag, Nonce, TurnInput, TurnMessage, UntrustedLine } from './fence.core.ts';
export { ANSWER_MAX, checkAnswer, evidenceNumbers, release } from './gate.core.ts';
export type { GateRules, Verdict, Why } from './gate.core.ts';
export {
  buildActionCard,
  DEFAULT_SNAPSHOT_STRING_MAX,
  DEFAULT_SUMMARY_MAX,
  DEFAULT_TITLE_MAX,
  DEFAULT_TOOL_JSON_MAX_BYTES,
  DEFAULT_TOOL_JSON_MAX_DEPTH,
  defangTitle,
  parseToolProposal,
  validateOperatorSnapshot,
} from './cards.core.ts';
export type {
  ActionCard,
  ActionCardSpec,
  ActionCatalog,
  ParsedToolProposal,
  SnapshotFieldSpec,
  SnapshotScalar,
  SnapshotSchema,
  ValidatedSnapshot,
} from './cards.core.ts';
export {
  ACTION_STATES,
  canTransition,
  createTurnProposalState,
  DEFAULT_MAX_PROPOSALS_PER_TURN,
  proposeAction,
  transitionAction,
} from './actions.core.ts';
export type {
  ActionEvent,
  ActionRecord,
  ActionState,
  ProposeOptions,
  TurnProposalState,
} from './actions.core.ts';

/** A nonce for one turn, from the system's own random source. */
export function newNonce(): Nonce {
  const made = parseNonce(randomBytes(12).toString('hex'));
  invariant(made.ok, 'llm-fence: twelve random bytes are a nonce');
  return made.value;
}
