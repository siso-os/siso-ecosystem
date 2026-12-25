// external-write-guard: may this write to somebody else's site be sent, sent again, or sent another way? A pure step(write, lane, event).
// A write is one intent. A lane is what all writes of one actor at one origin share: the token bucket, the pause after "slow down", and
// the stop after a challenge. The shell sends, reads back and saves; every decision is here. Integers and coded names only, so it can
// be lowered to a table or a proved kernel as it stands.
//   one-shot     (a message, a payment, a post) is never sent twice on a guess. Whatever came back other than ok or not-found, the
//                remote is read first, and only "it is not there" allows another send.
//   idempotent   may be sent again after a pause, up to maxAttempts.
//   fallback     the heavy full page is opened for shape-drift only: the site changed. Being limited, signed out or challenged is an
//                answer, and a heavier request is the wrong reply to it.
// The shell's side: save the write and its lane before the send (with a compare-and-swap, when two workers can pick up one write), and
// give `restarted` after a start. `read-back` must ask the remote for this very intent; give 'unknown' when it cannot tell.
import { unreachable } from '../../contract/contract.api.ts';
import { err, invariant, ok, type Parsed } from '../../contract/index.ts';

/** The code of a name is its place in its table. */
export const EXTERNAL_OUTCOMES = ['ok', 'rate-limited', 'signed-out', 'challenge', 'shape-drift', 'not-found', 'unknown-in-flight'] as const;
export type ExternalOutcome = (typeof EXTERNAL_OUTCOMES)[number];
export const WRITE_PHASES = ['ready', 'in-flight', 'verify', 'blocked', 'done', 'failed'] as const;
export type WritePhase = (typeof WRITE_PHASES)[number];
export type WritePolicy = 'idempotent' | 'one-shot';
/** `light` is the site's own small request; `page` drives the full page. */
export type WriteRoute = 'light' | 'page';

export interface HttpEvidence {
  /** null: no answer came. */
  readonly status: number | null;
  readonly challenged: boolean;
  readonly signedOut: boolean;
  /** The body is what this call returns. */
  readonly shapeOk: boolean;
}
/** Anything not positively known is unknown-in-flight: the write may have happened. A 403 is a challenge: a person has to look. */
export function classifyOutcome(h: HttpEvidence): ExternalOutcome {
  if (h.status === null) return 'unknown-in-flight';
  if (h.challenged || h.status === 403) return 'challenge';
  if (h.status === 429) return 'rate-limited';
  if (h.signedOut || h.status === 401) return 'signed-out';
  if (h.status === 404 || h.status === 410) return 'not-found';
  if (h.status >= 200 && h.status < 300) return h.shapeOk ? 'ok' : 'shape-drift';
  return h.status === 400 || h.status === 415 || h.status === 422 ? 'shape-drift' : 'unknown-in-flight';
}
export const mayFallBack = (o: ExternalOutcome): boolean => o === 'shape-drift';

export interface WriteConfig {
  /** Tokens a full bucket holds, and gets back every `perMs`. */
  readonly burst: number;
  readonly perMs: number;
  /** Pause of the whole lane after rate-limited, when the site names none. */
  readonly cooldownMs: number;
  /** How long an unanswered send may still land: no read-back is believed, and nothing is sent again, before that. */
  readonly settleMs: number;
  readonly maxAttempts: number;
}
export interface Lane {
  /** One token is `perMs` units, so that refilling is exact in integers. */
  readonly units: number;
  readonly at: number;
  readonly pausedUntil: number;
  /** Signed out or challenged: nobody sends until a person cleared it. */
  readonly blocked: boolean;
}
export interface WriteState {
  readonly phase: WritePhase;
  readonly policy: WritePolicy;
  readonly route: WriteRoute;
  readonly attempts: number;
  readonly notBefore: number;
}
export type WriteEvent =
  | { readonly kind: 'go'; readonly now: number }
  /** `attempt` is the number the send action carried: a late answer to an earlier send is not taken for this one. */
  | { readonly kind: 'outcome'; readonly attempt: number; readonly outcome: ExternalOutcome; readonly now: number; readonly retryAfterMs?: number }
  | { readonly kind: 'read-back'; readonly found: 'applied' | 'absent' | 'unknown'; readonly now: number }
  /** A person signed in again or answered the challenge. */
  | { readonly kind: 'cleared'; readonly now: number }
  | { readonly kind: 'restarted'; readonly now: number };
export type WriteAction =
  | { readonly kind: 'none' | 'read-back' | 'needs-human' | 'done' | 'failed' }
  | { readonly kind: 'wait'; readonly until: number }
  | { readonly kind: 'send'; readonly route: WriteRoute; readonly attempt: number };
export interface WriteStep { readonly write: WriteState; readonly lane: Lane; readonly action: WriteAction }

const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

export function writeConfig(c: WriteConfig): WriteConfig {
  for (const key of ['burst', 'perMs', 'maxAttempts'] as const) invariant(whole(c[key]) && c[key] > 0, `external write: ${key} must be a positive integer`);
  for (const key of ['cooldownMs', 'settleMs'] as const) invariant(whole(c[key]), `external write: ${key} must be a whole number`);
  invariant(Number.isSafeInteger(c.burst * c.perMs), 'external write: burst * perMs is too large');
  return c;
}
export const startWrite = (policy: WritePolicy): WriteState => ({ phase: 'ready', policy, route: 'light', attempts: 0, notBefore: 0 });
export const startLane = (now: number, c: WriteConfig): Lane => ({ units: c.burst * c.perMs, at: now, pausedUntil: 0, blocked: false });
/** Where a lane is kept. Two different pairs never share a key, whatever characters they hold. */
export const laneKey = (actor: string, origin: string): string => JSON.stringify([actor, origin]);

function refill(l: Lane, now: number, c: WriteConfig): Lane {
  const passed = Math.min(Math.max(0, now - l.at), c.perMs); // one perMs fills an empty bucket
  return { ...l, units: Math.min(c.burst * c.perMs, l.units + passed * c.burst), at: Math.max(l.at, now) };
}

const REST: Readonly<Record<Exclude<WritePhase, 'ready' | 'verify'>, WriteAction>> = {
  'in-flight': { kind: 'none' }, blocked: { kind: 'needs-human' }, done: { kind: 'done' }, failed: { kind: 'failed' },
};
const NONE: WriteAction = { kind: 'none' };

function go(w: WriteState, l: Lane, now: number, c: WriteConfig): WriteStep {
  const same = (action: WriteAction): WriteStep => ({ write: w, lane: l, action });
  if (w.phase !== 'ready' && w.phase !== 'verify') return same(REST[w.phase]);
  if (w.phase === 'ready' && w.attempts >= c.maxAttempts) return { write: { ...w, phase: 'failed' }, lane: l, action: { kind: 'failed' } };
  if (l.blocked) return same({ kind: 'needs-human' });
  const until = Math.max(w.notBefore, l.pausedUntil); // a read-back asks the same site, so the pause holds it back too
  if (now < until) return same({ kind: 'wait', until });
  if (w.phase === 'verify') return same({ kind: 'read-back' });
  const lane = refill(l, now, c);
  if (lane.units < c.perMs) return { write: w, lane, action: { kind: 'wait', until: lane.at + Math.ceil((c.perMs - lane.units) / c.burst) } };
  const attempt = w.attempts + 1;
  return {
    write: { ...w, phase: 'in-flight', attempts: attempt }, lane: { ...lane, units: lane.units - c.perMs },
    action: { kind: 'send', route: w.route, attempt },
  };
}

function answered(w: WriteState, l: Lane, outcome: ExternalOutcome, now: number, pauseMs: number, c: WriteConfig): WriteStep {
  // The one place where a write that may have happened goes on: a one-shot only by way of the remote.
  const again: WritePhase = w.policy === 'one-shot' ? 'verify' : 'ready';
  const notBefore = now + c.settleMs;
  switch (outcome) {
    case 'ok': return { write: { ...w, phase: 'done' }, lane: l, action: { kind: 'done' } };
    case 'not-found': return { write: { ...w, phase: 'failed' }, lane: l, action: { kind: 'failed' } };
    case 'signed-out':
    case 'challenge': return { write: { ...w, phase: 'blocked', notBefore }, lane: { ...l, blocked: true }, action: { kind: 'needs-human' } };
    case 'rate-limited': {
      const until = now + pauseMs;
      return {
        write: { ...w, phase: again, notBefore },
        lane: { ...l, units: 0, at: Math.max(l.at, now), pausedUntil: Math.max(l.pausedUntil, until) }, action: NONE,
      };
    }
    case 'unknown-in-flight': return { write: { ...w, phase: again, notBefore }, lane: l, action: NONE };
    case 'shape-drift':
      if (w.route === 'page' && w.policy === 'idempotent') return { write: { ...w, phase: 'failed' }, lane: l, action: { kind: 'failed' } };
      return { write: { ...w, phase: again, route: 'page', notBefore }, lane: l, action: NONE };
    default: return unreachable(outcome, 'external outcome');
  }
}

/** Total and pure: the same write, lane and event always give the same answer. */
export function stepWrite(w: WriteState, l: Lane, e: WriteEvent, c: WriteConfig): WriteStep {
  invariant(whole(e.now), 'external write: now must be whole milliseconds');
  const ignored: WriteStep = { write: w, lane: l, action: NONE };
  switch (e.kind) {
    case 'go': return go(w, l, e.now, c);
    case 'outcome': {
      if (w.phase !== 'in-flight' || e.attempt !== w.attempts) return ignored;
      const pause = e.retryAfterMs ?? 0;
      invariant(whole(pause), 'external write: retryAfterMs must be whole milliseconds');
      return answered(w, l, e.outcome, e.now, Math.max(pause, c.cooldownMs), c);
    }
    case 'read-back':
      if (w.phase !== 'verify' || e.now < w.notBefore) return ignored;
      if (e.found === 'applied') return { write: { ...w, phase: 'done' }, lane: l, action: { kind: 'done' } };
      return e.found === 'absent'
        ? { write: { ...w, phase: 'ready' }, lane: l, action: NONE }
        : { write: { ...w, phase: 'blocked' }, lane: l, action: { kind: 'needs-human' } };
    case 'cleared': {
      const phase = w.phase !== 'blocked' ? w.phase : w.policy === 'one-shot' ? 'verify' : 'ready';
      return { write: { ...w, phase }, lane: { ...l, blocked: false }, action: NONE };
    }
    case 'restarted': return w.phase === 'in-flight' ? answered(w, l, 'unknown-in-flight', e.now, 0, c) : ignored;
    default: return unreachable(e, 'write event');
  }
}

export type JarKind = 'none' | 'guest' | 'authenticated';
export interface IncomingJar {
  readonly hasSessionCookie: boolean;
  /** What an authoritative page said with this jar: an account name, a signed-in API answer. Not that a cookie exists. */
  readonly signedIn: 'confirmed' | 'denied' | 'unknown';
}
export type JarVerdict = { readonly store: false } | { readonly store: true; readonly as: 'guest' | 'authenticated' };
/** A site that gives guests a session cookie too makes a signed-out jar look like a session: there, only a confirmed sign-in is one. */
export function judgeJar(current: JarKind, incoming: IncomingJar, guestCookieSite: boolean): JarVerdict {
  const cookieIsProof = !guestCookieSite && incoming.hasSessionCookie && incoming.signedIn === 'unknown';
  if (incoming.signedIn === 'confirmed' || cookieIsProof) return { store: true, as: 'authenticated' };
  return current === 'authenticated' ? { store: false } : { store: true, as: 'guest' };
}

export interface CookieNames { readonly auth: readonly string[]; readonly csrf: readonly string[] }
/** Auth cookies first, then CSRF, then the rest in their order, and only then the cap. An error when the cap would cut one that signs in. */
export function capCookies<T extends { readonly name: string }>(cookies: readonly T[], maxCookies: number, names: CookieNames): Parsed<readonly T[]> {
  if (!whole(maxCookies) || maxCookies === 0) return err('cookie cap: maxCookies must be a positive integer');
  const rank = (c: T): number => (names.auth.includes(c.name) ? 0 : names.csrf.includes(c.name) ? 1 : 2);
  const needed = cookies.filter((c) => rank(c) < 2).length;
  if (needed > maxCookies) return err(`cookie cap: ${needed} auth and CSRF cookies do not fit in ${maxCookies}`);
  return ok(cookies.toSorted((a, b) => rank(a) - rank(b)).slice(0, maxCookies));
}
