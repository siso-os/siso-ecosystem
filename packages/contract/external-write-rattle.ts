// external-write-rattle: may this write to somebody else's site be sent, sent again, or sent another way? The proved core answers it
// (formal/external-write-core): there, a write that was sent is a debt that only the remote's own word ends, and code that forgets it does not
// compile. The shell sends, reads back and saves. States, events and limits are those of store/resilience/external-write-guard.ts, its unproved twin.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invariant } from './assert.ts';
import { lowFirst, provedCore } from './bounded.ts';

/** The code of a name is its place. */
const PHASES = ['ready', 'in-flight', 'verify', 'blocked', 'done', 'failed'] as const;
const OUTCOMES = ['ok', 'rate-limited', 'signed-out', 'challenge', 'shape-drift', 'not-found', 'unknown-in-flight'] as const;
const FOUND = ['applied', 'absent', 'unknown'] as const;
const KINDS = ['go', 'outcome', 'read-back', 'cleared', 'restarted'] as const;
const WORDS = ['none', 'read-back', 'needs-human', 'done', 'failed', 'wait', 'send'] as const;

export type ProvedOutcome = (typeof OUTCOMES)[number];
export interface ProvedWrite {
  readonly phase: (typeof PHASES)[number]; readonly policy: 'idempotent' | 'one-shot'; readonly route: 'light' | 'page';
  readonly attempts: number; readonly notBefore: number;
}
export interface ProvedLane { readonly units: number; readonly at: number; readonly pausedUntil: number; readonly blocked: boolean }
export interface ProvedWriteLimits {
  readonly burst: number; readonly perMs: number; readonly cooldownMs: number; readonly settleMs: number; readonly maxAttempts: number;
}
export type ProvedWriteEvent =
  | { readonly kind: 'go' | 'cleared' | 'restarted'; readonly now: number }
  | { readonly kind: 'outcome'; readonly attempt: number; readonly outcome: ProvedOutcome; readonly now: number; readonly retryAfterMs?: number }
  | { readonly kind: 'read-back'; readonly found: (typeof FOUND)[number]; readonly now: number };
export type ProvedWriteAction =
  | { readonly kind: 'none' | 'read-back' | 'needs-human' | 'done' | 'failed' }
  | { readonly kind: 'wait'; readonly until: number }
  | { readonly kind: 'send'; readonly route: 'light' | 'page'; readonly attempt: number };
export interface ProvedWriteStep { readonly write: ProvedWrite; readonly lane: ProvedLane; readonly action: ProvedWriteAction }

export const askWriteCore = provedCore(() => readFileSync(join(import.meta.dirname, '../formal/external-write-core/external-write.wasm')));

function whole(n: number): number[] {
  invariant(Number.isSafeInteger(n) && n >= 0, `external write: ${n} is not a whole number`);
  return lowFirst(n, 7);
}
export function writeQuestion(w: ProvedWrite, l: ProvedLane, e: ProvedWriteEvent, c: ProvedWriteLimits): number[] {
  const flags = Number(w.policy === 'one-shot') + 2 * Number(w.route === 'page') + 4 * Number(l.blocked);
  const kept = [w.attempts, w.notBefore, l.units, l.at, l.pausedUntil, c.burst, c.perMs, c.cooldownMs, c.settleMs, c.maxAttempts];
  const [what, of, rest] = e.kind === 'outcome' ? [OUTCOMES.indexOf(e.outcome), e.attempt, e.retryAfterMs ?? 0]
    : [e.kind === 'read-back' ? FOUND.indexOf(e.found) : 0, 0, 0];
  return [0, PHASES.indexOf(w.phase), flags, ...kept.flatMap(whole), KINDS.indexOf(e.kind), what, ...[of, e.now, rest].flatMap(whole)];
}
/** One event. The same write, lane, event and limits always give the same answer. */
export function stepProvedWrite(w: ProvedWrite, l: ProvedLane, e: ProvedWriteEvent, c: ProvedWriteLimits): ProvedWriteStep {
  const said = Buffer.from(askWriteCore(writeQuestion(w, l, e, c)));
  invariant(said.length === 45, 'external write: burst, perMs and maxAttempts must be positive, and burst * perMs a safe integer');
  const word = WORDS[said.readUInt8(0)], phase = PHASES[said.readUInt8(8)], flags = said.readUInt8(9);
  invariant(word !== undefined && phase !== undefined, 'external write: the core said a word that is not in its table');
  const number = (at: number): number => said.readUIntLE(at, 6) + said.readUInt8(at + 6) * 2 ** 48;
  const route = flags % 4 >= 2 ? 'page' : 'light', attempts = number(10);
  return {
    write: { phase, policy: w.policy, route, attempts, notBefore: number(17) },
    lane: { units: number(24), at: number(31), pausedUntil: number(38), blocked: flags >= 4 },
    action: word === 'wait' ? { kind: word, until: number(1) } : word === 'send' ? { kind: word, route, attempt: attempts } : { kind: word },
  };
}

/** What an HTTP answer says of the write; `status` null: no answer came. */
export interface ProvedEvidence { readonly status: number | null; readonly challenged: boolean; readonly signedOut: boolean; readonly shapeOk: boolean }
export function classifyProved(h: ProvedEvidence): ProvedOutcome {
  invariant(h.status === null || (Number.isInteger(h.status) && h.status > 0 && h.status < 65_536), `external write: ${h.status} is no HTTP status`);
  const [code = 255] = askWriteCore([1, ...lowFirst(h.status ?? 0, 2), Number(h.challenged) + 2 * Number(h.signedOut) + 4 * Number(h.shapeOk)]);
  const outcome = OUTCOMES[code];
  invariant(outcome !== undefined, 'external write: the core gave no outcome');
  return outcome;
}
