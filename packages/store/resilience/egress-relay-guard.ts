// egress-relay-guard: what a relay may do with one upstream socket, as a pure step(state, event). A relay reads bytes from a local
// source (loopback) and pushes them to a remote that can be slow, can refuse the key, or can go away. The shell owns the sockets and
// does what the action says; every decision is here. Numbers are integers and every name has a code (its place in the table), so the
// function can be lowered to a table or a proved kernel as it stands.
//   bounded     what is written and not yet drained never passes maxBufferedBytes, and never waits longer than maxStallMs: the socket
//               is destroyed and dialled again. Memory does not grow with a slow remote.
//   refusals    only the remote clears them: by draining bytes of an accepted push, or with rotated credentials. Loopback bytes never do.
//               At refusalLimit the relay holds until the credentials change.
//   flowing     is said of drained upstream bytes only. A busy source with no upstream is not flowing.
//   one socket  every socket has an epoch. An event of another epoch changes nothing, so a late close cannot end the new connection.
// The shell's side: give `drained` only for bytes the upstream socket took, `destroy` must stop the push at once, and save
// durableRelay() before the dial and after a refusal. A crash between a refusal and its save costs one more dial, not a fresh budget.
import { unreachable } from '../../contract/contract.api.ts';
import { invariant } from '../../contract/index.ts';

/** The code of a verdict is its place here. */
export const UPSTREAM_VERDICTS = ['connecting', 'open', 'refused', 'dropped'] as const;
export type UpstreamVerdict = (typeof UPSTREAM_VERDICTS)[number];

export interface RelayConfig {
  /** Bytes that may wait for the remote. Must be larger than the largest chunk, or that chunk alone ends every socket. */
  readonly maxBufferedBytes: number;
  /** How long a dial, or waiting bytes, may go without progress. Also how long a drain counts as flowing. */
  readonly maxStallMs: number;
  /** Refusals of one key before the relay holds. */
  readonly refusalLimit: number;
}
/** What must outlive the process. */
export interface DurableRelay {
  readonly epoch: number;
  readonly refusedCount: number;
  readonly held: boolean;
  /** Version of the credentials the next dial uses. */
  readonly credentials: number;
}
export interface RelayState extends DurableRelay {
  readonly verdict: UpstreamVerdict;
  /** A socket of this epoch exists. */
  readonly live: boolean;
  readonly dialedWith: number;
  readonly bufferedBytes: number;
  /** Last progress: the dial, the first byte into an empty buffer, or a drain. */
  readonly lastDrainAt: number;
  /** This socket drained upstream bytes at least once, last at `deliveredAt`. */
  readonly delivered: boolean;
  readonly deliveredAt: number;
}
export type RelayEvent =
  | { readonly kind: 'dial'; readonly now: number }
  | { readonly kind: 'accepted'; readonly epoch: number; readonly now: number }
  | { readonly kind: 'refused'; readonly epoch: number; readonly now: number }
  | { readonly kind: 'closed'; readonly epoch: number; readonly now: number }
  | { readonly kind: 'drained'; readonly epoch: number; readonly bytes: number; readonly now: number }
  | { readonly kind: 'source-bytes'; readonly bytes: number; readonly now: number }
  | { readonly kind: 'tick'; readonly now: number }
  | { readonly kind: 'credentials-rotated'; readonly version: number; readonly now: number };
export type TeardownReason = 'overflow' | 'stalled' | 'refused' | 'stale';
export type RelayAction =
  | { readonly kind: 'none' }
  /** The relay holds: the key was refused too often. Ask for new credentials. */
  | { readonly kind: 'hold' }
  | { readonly kind: 'open'; readonly epoch: number }
  | { readonly kind: 'write'; readonly epoch: number }
  /** No open upstream: the bytes go nowhere and count for nothing. */
  | { readonly kind: 'discard' }
  | { readonly kind: 'destroy'; readonly epoch: number; readonly reason: TeardownReason };
export interface RelayStep { readonly state: RelayState; readonly action: RelayAction }

const positive = (n: number): boolean => Number.isSafeInteger(n) && n > 0;
const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

export function relayConfig(c: RelayConfig): RelayConfig {
  for (const key of ['maxBufferedBytes', 'maxStallMs', 'refusalLimit'] as const) invariant(positive(c[key]), `relay: ${key} must be a positive integer`);
  return c;
}
/** A relay with no socket. Given what an earlier process saved, it keeps the refusals and the hold. */
export function startRelay(saved: DurableRelay = { epoch: 0, refusedCount: 0, held: false, credentials: 0 }): RelayState {
  invariant(whole(saved.epoch) && whole(saved.refusedCount) && whole(saved.credentials), 'relay: saved counters must be whole numbers');
  return {
    ...durableRelay(saved), verdict: saved.held ? 'refused' : 'dropped', live: false, dialedWith: saved.credentials,
    bufferedBytes: 0, lastDrainAt: 0, delivered: false, deliveredAt: 0,
  };
}
export const durableRelay = (s: DurableRelay): DurableRelay =>
  ({ epoch: s.epoch, refusedCount: s.refusedCount, held: s.held, credentials: s.credentials });

/** A clock that went back reads as no time passed. */
const since = (now: number, at: number): number => Math.max(0, now - at);

/** The upstream took bytes on this very socket, and lately. The only thing a status page may call live. */
export const isFlowing = (s: RelayState, now: number, c: RelayConfig): boolean =>
  s.live && s.verdict === 'open' && s.delivered && since(now, s.deliveredAt) < c.maxStallMs;

const NONE: RelayAction = { kind: 'none' };
const stay = (state: RelayState, action: RelayAction = NONE): RelayStep => ({ state, action });
const gone = (s: RelayState, verdict: 'refused' | 'dropped'): RelayState => ({ ...s, verdict, live: false, bufferedBytes: 0, delivered: false });
const teardown = (s: RelayState, reason: 'overflow' | 'stalled'): RelayStep =>
  ({ state: gone(s, 'dropped'), action: { kind: 'destroy', epoch: s.epoch, reason } });
const isStalled = (s: RelayState, now: number, c: RelayConfig): boolean =>
  s.live && (s.verdict === 'connecting' || s.bufferedBytes > 0) && since(now, s.lastDrainAt) >= c.maxStallMs;

/** Total and pure: the same state and event always give the same answer. */
export function stepRelay(s: RelayState, e: RelayEvent, c: RelayConfig): RelayStep {
  invariant(whole(e.now), 'relay: now must be whole milliseconds');
  switch (e.kind) {
    case 'dial': {
      if (s.held) return stay(s, { kind: 'hold' });
      if (s.live) return stay(s);
      const epoch = s.epoch + 1;
      return {
        state: { ...gone(s, 'dropped'), verdict: 'connecting', live: true, epoch, dialedWith: s.credentials, lastDrainAt: e.now },
        action: { kind: 'open', epoch },
      };
    }
    case 'accepted':
      if (!s.live || e.epoch !== s.epoch) return stay(s, { kind: 'destroy', epoch: e.epoch, reason: 'stale' });
      return s.verdict === 'connecting' ? stay({ ...s, verdict: 'open', lastDrainAt: e.now }) : stay(s);
    case 'refused': {
      if (!s.live || e.epoch !== s.epoch) return stay(s);
      // A refusal of the old key says nothing about the key that replaced it.
      const refusedCount = s.dialedWith === s.credentials ? s.refusedCount + 1 : s.refusedCount;
      return {
        state: { ...gone(s, 'refused'), refusedCount, held: refusedCount >= c.refusalLimit },
        action: { kind: 'destroy', epoch: s.epoch, reason: 'refused' },
      };
    }
    case 'closed':
      return s.live && e.epoch === s.epoch ? stay(gone(s, 'dropped')) : stay(s);
    case 'drained': {
      invariant(whole(e.bytes), 'relay: drained bytes must be a whole number');
      if (!s.live || e.epoch !== s.epoch || s.verdict !== 'open') return stay(s);
      const took = Math.min(e.bytes, s.bufferedBytes);
      if (took === 0) return stay(s); // proves nothing: no byte of ours left
      return stay({ ...s, bufferedBytes: s.bufferedBytes - took, lastDrainAt: e.now, delivered: true, deliveredAt: e.now, refusedCount: 0 });
    }
    case 'source-bytes': {
      invariant(whole(e.bytes), 'relay: source bytes must be a whole number');
      if (isStalled(s, e.now, c)) return teardown(s, 'stalled');
      if (!s.live || s.verdict !== 'open' || e.bytes === 0) return stay(s, { kind: 'discard' });
      if (e.bytes > c.maxBufferedBytes - s.bufferedBytes) return teardown(s, 'overflow');
      return {
        state: { ...s, bufferedBytes: s.bufferedBytes + e.bytes, lastDrainAt: s.bufferedBytes === 0 ? e.now : s.lastDrainAt },
        action: { kind: 'write', epoch: s.epoch },
      };
    }
    case 'tick':
      return isStalled(s, e.now, c) ? teardown(s, 'stalled') : stay(s);
    case 'credentials-rotated':
      invariant(whole(e.version), 'relay: the credentials version must be a whole number');
      // A push that runs on the old key is left alone; the next dial uses the new one.
      return e.version > s.credentials ? stay({ ...s, credentials: e.version, refusedCount: 0, held: false }) : stay(s);
    default:
      return unreachable(e, 'relay event');
  }
}
