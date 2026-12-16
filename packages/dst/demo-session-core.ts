// Pure core: one creator, several rooms, each off-air, live or private. No I/O, no clock, no randomness.
import { ZERO_CENTS, addCents, sumCents, unreachable } from '../contract/contract.api.ts';
import type { Cents, MonotonicMs } from '../contract/index.ts';

export type RoomMode = 'off-air' | 'live' | 'private';
export type Room = { readonly id: string; readonly mode: RoomMode; readonly earned: Cents };

export type Session = {
  readonly rooms: readonly Room[];
  readonly total: Cents;
  readonly lastAt: MonotonicMs;
  readonly seen: ReadonlySet<string>;
};

type Base = { readonly id: string; readonly room: string; readonly at: MonotonicMs };
export type Command =
  | (Base & { readonly kind: 'go-live' })
  | (Base & { readonly kind: 'start-private' })
  | (Base & { readonly kind: 'end-private' })
  | (Base & { readonly kind: 'go-off-air' })
  | (Base & { readonly kind: 'tip'; readonly cents: Cents });

/** A command before the server stamps its arrival time. */
export type CommandDraft = Command extends infer C ? (C extends Command ? Omit<C, 'at'> : never) : never;

export const stamp = (draft: CommandDraft, at: MonotonicMs): Command => ({ ...draft, at });

export type Outcome = 'applied' | 'rejected' | 'duplicate';
export type Step = { readonly session: Session; readonly outcome: Outcome; readonly reason: string };
export type Reducer = (session: Session, command: Command) => Step;

export function newSession(roomIds: readonly string[]): Session {
  return {
    rooms: roomIds.map((id) => ({ id, mode: 'off-air', earned: ZERO_CENTS })),
    total: ZERO_CENTS,
    lastAt: 0 as MonotonicMs,
    seen: new Set(),
  };
}

const setMode = (rooms: readonly Room[], id: string, mode: RoomMode): Room[] =>
  rooms.map((r) => (r.id === id ? { ...r, mode } : r));

function decide(s: Session, c: Command, room: Room): { rooms: readonly Room[]; total: Cents } | string {
  const anyPrivate = s.rooms.some((r) => r.mode === 'private');
  switch (c.kind) {
    case 'go-live':
      if (room.mode !== 'off-air') return `go-live: ${room.id} is ${room.mode}`;
      if (anyPrivate) return 'go-live: a private show is running';
      return { rooms: setMode(s.rooms, room.id, 'live'), total: s.total };
    case 'start-private':
      if (room.mode !== 'live') return `start-private: ${room.id} is ${room.mode}`;
      return { rooms: s.rooms.map((r) => ({ ...r, mode: r.id === room.id ? 'private' : 'off-air' })), total: s.total };
    case 'end-private':
      if (room.mode !== 'private') return `end-private: ${room.id} is ${room.mode}`;
      return { rooms: setMode(s.rooms, room.id, 'live'), total: s.total };
    case 'go-off-air':
      if (room.mode === 'off-air') return `go-off-air: ${room.id} already off-air`;
      return { rooms: setMode(s.rooms, room.id, 'off-air'), total: s.total };
    case 'tip':
      if (room.mode === 'off-air') return `tip: ${room.id} is off-air`;
      if (c.cents <= 0) return `tip: ${c.cents} is not positive`;
      return {
        rooms: s.rooms.map((r) => (r.id === room.id ? { ...r, earned: addCents(r.earned, c.cents) } : r)),
        total: addCents(s.total, c.cents),
      };
    default:
      return unreachable(c, 'decide');
  }
}

/** Applies one command. Commands are idempotent by id; time only moves forward. */
export const reduce: Reducer = (s, c) => {
  if (s.seen.has(c.id)) return { session: s, outcome: 'duplicate', reason: `duplicate ${c.id}` };
  const room = s.rooms.find((r) => r.id === c.room);
  const lastAt = (c.at > s.lastAt ? c.at : s.lastAt);
  const seen = new Set(s.seen).add(c.id);
  if (room === undefined) return { session: { ...s, seen, lastAt }, outcome: 'rejected', reason: `unknown room ${c.room}` };
  const next = decide(s, c, room);
  if (typeof next === 'string') return { session: { ...s, seen, lastAt }, outcome: 'rejected', reason: next };
  return { session: { rooms: next.rooms, total: next.total, seen, lastAt }, outcome: 'applied', reason: c.kind };
};

/** Every invariant that must hold after every step; returns the broken ones by name. */
export function violations(s: Session): string[] {
  const out: string[] = [];
  const privateRooms = s.rooms.filter((r) => r.mode === 'private');
  if (privateRooms.length > 1) out.push('at-most-one-private');
  if (privateRooms.length === 1 && s.rooms.some((r) => r.mode === 'live')) out.push('private-excludes-live');
  if (!s.rooms.every((r) => Number.isSafeInteger(r.earned) && r.earned >= 0)) out.push('earned-is-non-negative-integer');
  if (sumCents(s.rooms.map((r) => r.earned)) !== s.total) out.push('ledger-balances');
  return out;
}
