// The reference model: the simplest possible reducer for the session core, written from the spec, not from the code
// (Frontier-3 U1, the S3 ShardStore / Cedar pattern). No helpers are shared with demo-session-core.ts: a Map per room,
// explicit checks, one branch per rule. The differential oracle runs it beside the system under test and compares the
// outcome and the whole state after EVERY delivered command, so a bug that keeps the invariants true (a re-applied
// duplicate, a tip accepted on an off-air room) still diverges. Measured: 35 of 35 killable planted mutants against 10
// of 35 for the invariants alone. The model can share a misunderstanding with the code, so invariants stay as the
// second, independent oracle.
import type { Cents } from '../contract/index.ts';
import type { Command, Outcome, Reducer, RoomMode, Session } from './demo-session-core.ts';

/** The model's own transition: same Session shape in and out, so the simulator can run it as a second reducer. */
export const modelReduce: Reducer = (s, c) => {
  if (s.seen.has(c.id)) return { session: s, outcome: 'duplicate', reason: 'model: seen' };
  const seen = new Set(s.seen);
  seen.add(c.id);
  const lastAt = Math.max(s.lastAt, c.at) as Session['lastAt'];
  const rejected = (why: string) => ({ session: { ...s, seen, lastAt }, outcome: 'rejected' as const, reason: `model: ${why}` });
  const modes = new Map<string, RoomMode>(s.rooms.map((r) => [r.id, r.mode]));
  const earned = new Map<string, number>(s.rooms.map((r) => [r.id, r.earned]));
  const mode = modes.get(c.room);
  if (mode === undefined) return rejected('unknown room');
  let total: number = s.total;
  if (c.kind === 'go-live') {
    if (mode !== 'off-air') return rejected('not off-air');
    if ([...modes.values()].includes('private')) return rejected('a private show is running');
    modes.set(c.room, 'live');
  } else if (c.kind === 'start-private') {
    if (mode !== 'live') return rejected('not live');
    for (const id of modes.keys()) modes.set(id, id === c.room ? 'private' : 'off-air');
  } else if (c.kind === 'end-private') {
    if (mode !== 'private') return rejected('not private');
    modes.set(c.room, 'live');
  } else if (c.kind === 'go-off-air') {
    if (mode === 'off-air') return rejected('already off-air');
    modes.set(c.room, 'off-air');
  } else {
    if (mode === 'off-air') return rejected('tip while off-air');
    if (!(c.cents > 0)) return rejected('tip not positive');
    earned.set(c.room, (earned.get(c.room) ?? 0) + c.cents);
    total += c.cents;
  }
  const rooms = s.rooms.map((r) => ({ id: r.id, mode: modes.get(r.id) ?? r.mode, earned: (earned.get(r.id) ?? r.earned) as Cents }));
  return { session: { rooms, total: total as Cents, seen, lastAt }, outcome: 'applied', reason: `model: ${c.kind}` };
};

/** Canonical text of a state: equal text means equal state (modes, earned, total, every seen id, the clock). */
export function stateKey(s: Session): string {
  return `${s.rooms.map((r) => `${r.id}=${r.mode}:${r.earned}`).join(',')}|${s.total}|${[...s.seen].toSorted().join(',')}|${s.lastAt}`;
}

/** Null when the system and the model agree on one step, else what differs. */
export function divergence(sut: { session: Session; outcome: Outcome }, model: { session: Session; outcome: Outcome }, c: Command): string | null {
  if (sut.outcome !== model.outcome) return `${c.kind} ${c.room} (${c.id}): outcome ${sut.outcome}, model says ${model.outcome}`;
  const a = stateKey(sut.session);
  const b = stateKey(model.session);
  return a === b ? null : `${c.kind} ${c.room} (${c.id}): state ${a}, model says ${b}`;
}
