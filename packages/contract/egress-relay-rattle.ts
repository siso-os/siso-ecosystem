// egress-relay-rattle: what a relay may do with its one upstream socket, answered by the proved core (formal/egress-relay-core). The shell owns
// the sockets and does what `action` says. States, events and limits are those of store/resilience/egress-relay-guard.ts, its unproved twin.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invariant } from './assert.ts';
import { lowFirst, provedCore } from './bounded.ts';

/** The code of a name is its place. */
const VERDICTS = ['connecting', 'open', 'refused', 'dropped'] as const;
const KINDS = ['dial', 'accepted', 'refused', 'closed', 'drained', 'source-bytes', 'tick', 'credentials-rotated'] as const;
const WORDS = ['none', 'hold', 'open', 'write', 'discard', 'overflow', 'stalled', 'refused', 'stale'] as const;

export interface ProvedRelay {
  readonly verdict: (typeof VERDICTS)[number]; readonly live: boolean; readonly held: boolean; readonly delivered: boolean;
  readonly epoch: number; readonly refusedCount: number; readonly credentials: number; readonly dialedWith: number;
  readonly bufferedBytes: number; readonly lastDrainAt: number; readonly deliveredAt: number;
}
export interface ProvedRelayEvent {
  readonly kind: (typeof KINDS)[number]; readonly now: number; readonly epoch?: number; readonly bytes?: number; readonly version?: number;
}
export interface ProvedRelayLimits { readonly maxBufferedBytes: number; readonly maxStallMs: number; readonly refusalLimit: number }
export type ProvedRelayAction =
  | { readonly kind: 'none' | 'hold' | 'discard' }
  | { readonly kind: 'open' | 'write'; readonly epoch: number }
  | { readonly kind: 'destroy'; readonly epoch: number; readonly reason: 'overflow' | 'stalled' | 'refused' | 'stale' };
/** `flowing`: the remote took bytes on this very socket, and lately. */
export interface ProvedRelayStep { readonly state: ProvedRelay; readonly action: ProvedRelayAction; readonly flowing: boolean }

export const askRelayCore = provedCore(() => readFileSync(join(import.meta.dirname, '../formal/egress-relay-core/egress-relay.wasm')));

function whole(n: number): number[] {
  invariant(Number.isSafeInteger(n) && n >= 0, `relay: ${n} is not a whole number`);
  return lowFirst(n, 7);
}
export function relayQuestion(s: ProvedRelay, e: ProvedRelayEvent, c: ProvedRelayLimits): number[] {
  const verdict = VERDICTS.indexOf(s.verdict);
  invariant(s.live === verdict < 2, 'relay: there is a socket while it connects or is open, and only then');
  const numbers = [
    s.epoch, s.refusedCount, s.credentials, s.dialedWith, s.bufferedBytes, s.lastDrainAt, s.deliveredAt, c.maxBufferedBytes, c.maxStallMs, c.refusalLimit,
  ];
  const about = [e.epoch ?? 0, e.bytes ?? e.version ?? 0, e.now];
  return [0, verdict, Number(s.held) + 2 * Number(s.delivered), ...numbers.flatMap(whole), KINDS.indexOf(e.kind), ...about.flatMap(whole)];
}
function actionOf(word: (typeof WORDS)[number], epoch: number): ProvedRelayAction {
  if (word === 'none' || word === 'hold' || word === 'discard') return { kind: word };
  return word === 'open' || word === 'write' ? { kind: word, epoch } : { kind: 'destroy', epoch, reason: word };
}
/** One event. The same state, event and limits always give the same answer. */
export function stepProvedRelay(s: ProvedRelay, e: ProvedRelayEvent, c: ProvedRelayLimits): ProvedRelayStep {
  const said = Buffer.from(askRelayCore(relayQuestion(s, e, c)));
  invariant(said.length === 59, 'relay: every limit must be a positive integer');
  const word = WORDS[said.readUInt8(0)], verdict = VERDICTS[said.readUInt8(8)], flags = said.readUInt8(9);
  invariant(word !== undefined && verdict !== undefined, 'relay: the core said a word that is not in its table');
  const number = (at: number): number => said.readUIntLE(at, 6) + said.readUInt8(at + 6) * 2 ** 48;
  return {
    action: actionOf(word, number(1)), flowing: flags >= 4,
    state: {
      verdict, live: verdict === 'connecting' || verdict === 'open', held: flags % 2 === 1, delivered: flags % 4 >= 2,
      epoch: number(10), refusedCount: number(17), credentials: number(24), dialedWith: number(31),
      bufferedBytes: number(38), lastDrainAt: number(45), deliveredAt: number(52),
    },
  };
}
