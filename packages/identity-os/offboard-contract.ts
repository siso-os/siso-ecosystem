// Offboarding, checked as a state machine over an event log. A person who has left holds nothing: every session is revoked,
// every service that keeps its own sessions or tokens has said so itself, and no old token is accepted again.
import { finding } from './finding.ts';
import type { Finding } from './finding.ts';

export type OffboardEvent =
  | { readonly type: 'session-issued'; readonly atMs: number; readonly person: string; readonly service: string; readonly session: string }
  | { readonly type: 'session-revoked'; readonly atMs: number; readonly session: string }
  | { readonly type: 'token-accepted'; readonly atMs: number; readonly service: string; readonly session: string }
  | { readonly type: 'offboard-started'; readonly atMs: number; readonly person: string }
  | { readonly type: 'service-revoked'; readonly atMs: number; readonly person: string; readonly service: string }
  | { readonly type: 'offboard-completed'; readonly atMs: number; readonly person: string };

export interface OffboardContract {
  /** Every service that can hold a session or token by itself, the identity service included. */
  readonly services: readonly string[];
  /** The longest a full revocation may take. Tokens are refused from the start, not from this deadline. */
  readonly deadlineMs: number;
}
interface Session {
  readonly person: string;
  readonly service: string;
  readonly live: boolean;
}
interface Leaver {
  readonly startedAtMs: number;
  readonly pending: ReadonlySet<string>;
  readonly phase: 'revoking' | 'done';
}
export interface OffboardState {
  readonly atMs: number;
  readonly sessions: ReadonlyMap<string, Session>;
  readonly leavers: ReadonlyMap<string, Leaver>;
}
export const NOBODY_LEFT: OffboardState = { atMs: -Infinity, sessions: new Map(), leavers: new Map() };

const FIX_REFUSE = 'Refuse by person, not only by session: check the leaver list on every request.';
const liveOf = (s: OffboardState, person: string): string[] =>
  [...s.sessions].filter(([, x]) => x.person === person && x.live).map(([id]) => id);

/** Moves the state on by one event, and names what that event proves is broken. */
export function stepOffboard(
  contract: OffboardContract,
  state: OffboardState,
  e: OffboardEvent,
  at = 'event',
): { readonly state: OffboardState; readonly findings: readonly Finding[] } {
  const out: Finding[] = [],
    bad = (rule: string, message: string, fix: string): void => {
      out.push(finding(rule, at, message, fix));
    };
  if (!Number.isFinite(e.atMs) || e.atMs < state.atMs)
    bad('offboard/out-of-order', 'its time is before the event above it', 'Write events in the order they happened.');
  if ('service' in e && !contract.services.includes(e.service))
    bad('offboard/unknown-service', `${e.service} is not in the contract, so nobody waits for it`, 'Add it to services.');
  const next = (change: Partial<OffboardState>): { state: OffboardState; findings: Finding[] } => ({
    state: { ...state, ...change, atMs: Math.max(state.atMs, Number.isFinite(e.atMs) ? e.atMs : state.atMs) },
    findings: out,
  });
  switch (e.type) {
    case 'session-issued': {
      if (state.leavers.has(e.person))
        bad('offboard/session-after-leaving', `${e.service} gave a new session to someone who has left`, FIX_REFUSE);
      if (state.sessions.has(e.session))
        bad('offboard/session-id-reused', 'this session id was given before', 'Give every session a new id.');
      return next({ sessions: new Map(state.sessions).set(e.session, { person: e.person, service: e.service, live: true }) });
    }
    case 'session-revoked': {
      const s = state.sessions.get(e.session);
      if (s === undefined) {
        bad('offboard/unknown-session', 'nobody issued this session', 'Log every session when it is issued.');
        return next({});
      }
      return next({ sessions: new Map(state.sessions).set(e.session, { ...s, live: false }) });
    }
    case 'token-accepted': {
      const s = state.sessions.get(e.session);
      if (s === undefined)
        bad('offboard/unknown-session', `${e.service} accepted a token nobody issued`, 'Log every session when it is issued.');
      else if (state.leavers.has(s.person))
        bad('offboard/stale-token', `${e.service} accepted a token of someone who has left`, FIX_REFUSE);
      else if (!s.live)
        bad(
          'offboard/stale-token',
          `${e.service} accepted a revoked session`,
          'Check revocation on every request, not when the token was made.',
        );
      return next({});
    }
    case 'offboard-started':
      if (state.leavers.has(e.person)) return next({});
      return next({
        leavers: new Map(state.leavers).set(e.person, { startedAtMs: e.atMs, pending: new Set(contract.services), phase: 'revoking' }),
      });
    case 'service-revoked': {
      const l = state.leavers.get(e.person);
      if (l === undefined) {
        bad('offboard/not-started', `${e.service} revoked someone who is not leaving`, 'Log offboard-started first.');
        return next({});
      }
      const sessions = new Map(state.sessions);
      for (const [id, s] of sessions) if (s.person === e.person && s.service === e.service) sessions.set(id, { ...s, live: false });
      return next({
        sessions,
        leavers: new Map(state.leavers).set(e.person, { ...l, pending: new Set([...l.pending].filter((x) => x !== e.service)) }),
      });
    }
    case 'offboard-completed': {
      const l = state.leavers.get(e.person);
      if (l === undefined) {
        bad('offboard/not-started', 'it is called complete but never began', 'Log offboard-started first.');
        return next({});
      }
      if (l.pending.size > 0)
        bad(
          'offboard/completed-early',
          `it is called complete while ${[...l.pending].join(', ')} has not answered`,
          'Wait for every service.',
        );
      if (liveOf(state, e.person).length > 0)
        bad('offboard/completed-early', 'it is called complete while a session is still live', 'Revoke every session first.');
      if (e.atMs - l.startedAtMs > contract.deadlineMs)
        bad('offboard/too-slow', 'it finished after the deadline', 'Revoke services side by side.');
      return next({ leavers: new Map(state.leavers).set(e.person, { ...l, phase: 'done' }) });
    }
    default: {
      const never: never = e;
      throw new Error(`unknown event ${JSON.stringify(never)}`);
    }
  }
}

/** Replays a whole log as it stood at `nowMs`, then names every leaver whose access is not fully gone in time. */
export function verifyOffboarding(contract: OffboardContract, events: readonly OffboardEvent[], nowMs: number): Finding[] {
  const out: Finding[] = [];
  if (contract.services.length === 0)
    out.push(
      finding(
        'offboard/no-services',
        'services',
        'no service is listed, so nothing would be waited for',
        'List every service that keeps sessions or tokens.',
      ),
    );
  let state = NOBODY_LEFT;
  for (const [i, e] of events.entries()) {
    const r = stepOffboard(contract, state, e, `events[${i}]`);
    state = r.state;
    out.push(...r.findings);
  }
  for (const [person, l] of state.leavers) {
    if (l.phase === 'done' || nowMs - l.startedAtMs <= contract.deadlineMs) continue;
    for (const service of l.pending)
      out.push(
        finding(
          'offboard/service-pending',
          `leavers.${person}`,
          `${service} never said it revoked them`,
          'Retry until that service answers, and alert while it does not.',
        ),
      );
    const live = liveOf(state, person).length;
    if (live > 0)
      out.push(
        finding(
          'offboard/session-alive',
          `leavers.${person}`,
          `${live} session(s) are still live past the deadline`,
          'Revoke every session of the person.',
        ),
      );
    if (l.pending.size === 0 && live === 0)
      out.push(
        finding('offboard/not-completed', `leavers.${person}`, 'everything is revoked but it was never closed', 'Log offboard-completed.'),
      );
  }
  return out;
}

/** The system under test: issue, use, revoke. `accepts` is asked as each service would ask it. */
export interface OffboardTarget {
  issue(person: string, service: string): string;
  offboard(person: string): void;
  accepts(session: string, service: string): boolean;
}

/** Offboards one of two people on your own code and tries every old token at every service. */
export function probeOffboarding(services: readonly string[], open: () => OffboardTarget): Finding[] {
  const out: Finding[] = [],
    t = open(),
    refused = (session: string, service: string): boolean => {
      try {
        return !t.accepts(session, service);
      } catch {
        return true;
      }
    };
  const old = services.map((s) => ({ service: s, leaver: t.issue('leaver', s), stayer: t.issue('stayer', s) }));
  for (const o of old)
    if (refused(o.leaver, o.service))
      out.push(finding('offboard/refuses-honest', 'probe', `${o.service} refused a fresh session`, 'Accept a live session.'));
  t.offboard('leaver');
  for (const o of old) {
    if (!refused(o.leaver, o.service))
      out.push(finding('offboard/stale-token', 'probe', `${o.service} still accepts a token of someone who has left`, FIX_REFUSE));
    if (refused(o.stayer, o.service))
      out.push(
        finding('offboard/refuses-honest', 'probe', `${o.service} locked out someone who stayed`, 'Revoke only the person who left.'),
      );
    let again: string | null;
    try {
      again = t.issue('leaver', o.service);
    } catch {
      again = null;
    }
    if (again !== null && !refused(again, o.service))
      out.push(finding('offboard/session-after-leaving', 'probe', `${o.service} let them sign in again`, FIX_REFUSE));
  }
  return out;
}
