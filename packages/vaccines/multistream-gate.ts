// Portable proof contracts. Adapters supply anonymized observations on one monotonic clock.
// Status: available via `packages/kit/gold-gate.ts` (`gold.multistream`), OFF by default (not switched on in CI yet; scar self-tests run in old-bugs).
// A run covers one exit's active interval, a cutoff rehearsal and a separate faulted transport drill.
import { isDeepStrictEqual } from 'node:util';
import { runVaccineSuite, type ScarVaccine, type VaccineSuiteReport } from './vaccine.ts';

interface Read {
  readonly host: string;
  readonly room: string;
  readonly via: 'room-reader' | 'direct';
  readonly reader: string;
  readonly purpose: 'poll' | 'before-action';
  readonly start: number;
  readonly finish: number;
  readonly retryAfter: number;
}

interface Tunnel {
  readonly tenant: string;
  readonly port: number;
  readonly privateCut: boolean;
  readonly framesDuringHold: number;
  readonly interruptions: number;
  readonly darkAt: number;
  readonly cutAt: number;
  readonly resumedAt: number;
  readonly blind: boolean;
  readonly word: 'live' | 'offline' | 'private' | 'unknown';
  readonly readAt: number;
  readonly privateLatched: boolean;
  readonly beforePush: 'permitted' | 'refused';
}

interface Reply {
  readonly port: number;
  readonly arrived: number;
  readonly answered: number;
  readonly status: 'ok' | 'unknown' | 429;
  readonly retryAfter: number;
}

interface Launch {
  readonly closedBeforeSetsid: readonly number[];
  readonly spoolBacking: 'disk' | 'tmpfs' | 'unknown';
  readonly cleanup: readonly string[];
}

interface Traffic {
  readonly activeFrom: number;
  readonly idleFrom: number;
  readonly cadence: number;
  readonly window: number;
  readonly hostLimit: number;
  readonly reads: readonly Read[];
}

// Only names and expiry metadata. Each provider supplies its login-only allowlist.
interface Identity {
  readonly loginOnly: readonly string[];
  readonly cookies: readonly { readonly name: string; readonly expires: number }[];
  readonly now: number;
  readonly signedIn: boolean;
  readonly jarSignedIn: boolean;
  readonly saved: boolean;
  readonly liveRevision: number;
  readonly jarRevision: number;
  readonly hydrated: boolean;
}

// Ordered observations for a single publisher (tenant, room and tab), including fault injections.
interface Cutoff {
  readonly target: string;
  readonly acknowledgedFor: string;
  readonly verifiedAt: number;
  readonly admittedAt: number;
  readonly normal: readonly string[];
  readonly stuckTab: readonly string[];
  readonly frozenController: readonly string[];
}

interface Mutation {
  readonly returnedAt: number;
  readonly since: number;
  readonly readStarted: number;
  readonly rearmedUntil: number;
  readonly patch: { readonly testUntil?: number };
  readonly storedUntil: number;
}

interface Soak {
  readonly affectedTenant: string;
  readonly tunnels: readonly Tunnel[];
  readonly log: readonly Reply[];
  readonly end: number;
  readonly normalBudget: number;
  readonly pausedBudget: number;
  readonly remainingPushes: number;
  readonly remainingStreams: number;
  readonly stopped: number;
  readonly continued: number;
  readonly recoverBy: number;
  readonly extraPresses: number;
}

export interface MultistreamEvidence {
  readonly launch: Launch;
  readonly traffic: Traffic;
  readonly identity: Identity;
  readonly cutoff: Cutoff;
  readonly mutation: Mutation;
  readonly soak: Soak;
}

const ticks = (...times: number[]) => times.every(t => Number.isSafeInteger(t) && t >= 0);

// Start order matters for cadence. A Retry-After starts when the response arrives, even across rooms.
function paced(t: Traffic): boolean {
  if (!ticks(t.activeFrom, t.idleFrom, t.cadence, t.window, t.hostLimit) || !t.cadence || !t.window || !t.hostLimit) return false;
  const rooms = new Map<string, { reader: string; due: number }>();
  const byHost = new Map<string, Read[]>();
  for (const r of t.reads.toSorted((a, b) => a.start - b.start)) {
    const prior = rooms.get(r.room);
    if (!r.reader || (prior && prior.reader !== r.reader)) return false;
    if (!r.host || !r.room || r.via !== 'room-reader' || !ticks(r.start, r.finish, r.retryAfter) || r.finish < r.start ||
        r.start < (prior?.due ?? t.activeFrom) || r.start >= t.idleFrom) return false;
    const pending = [r];
    let count = 1;
    for (const p of byHost.get(r.host) ?? []) {
      if (p.finish <= r.start && p.finish + p.retryAfter > r.start) return false;
      const inWindow = p.start + t.window > r.start;
      if (inWindow) count++;
      if (inWindow || p.finish > r.start) pending.push(p);
    }
    if (count > t.hostLimit) return false;
    byHost.set(r.host, pending);
    rooms.set(r.room, { reader: r.reader, due: Math.max(r.start + t.cadence, r.finish) });
  }
  return t.reads.some(r => r.purpose === 'before-action') && t.reads.some(r => r.purpose === 'poll');
}

function identitySafe(i: Identity): boolean {
  const login = i.cookies.some(c => i.loginOnly.includes(c.name) && c.expires > i.now);
  return ticks(i.now, i.liveRevision, i.jarRevision) && i.loginOnly.length > 0 && i.cookies.every(c => ticks(c.expires)) &&
    i.signedIn === login &&
    !(i.saved && i.jarSignedIn && !login) && !(i.hydrated && i.liveRevision > i.jarRevision);
}

function cutoffProved(c: Cutoff): boolean {
  return c.target.length > 0 && c.acknowledgedFor === c.target && ticks(c.verifiedAt, c.admittedAt) && c.verifiedAt < c.admittedAt &&
    isDeepStrictEqual(c.normal, ['tracks-stopped', 'peers-closed', 'blank', 'close', 'target-gone']) &&
    isDeepStrictEqual(c.stuckTab, ['close', 'target-present', 'SIGKILL', 'browser-exit']) &&
    isDeepStrictEqual(c.frozenController, ['external-pidfd-armed', 'SIGSTOP', 'heartbeat-lost', 'SIGKILL', 'browser-exit']);
}

function fresh(m: Mutation): boolean {
  const deadline = Object.hasOwn(m.patch, 'testUntil') ? m.patch.testUntil : m.rearmedUntil;
  return ticks(m.returnedAt, m.since, m.readStarted, m.rearmedUntil, m.storedUntil) &&
    m.returnedAt <= m.since && m.since <= m.readStarted && m.storedUntil === deadline;
}

function isolated(s: Soak): boolean {
  const tenants = new Set(s.tunnels.map(t => t.tenant));
  return tenants.size >= 2 && tenants.has(s.affectedTenant) &&
    s.tunnels.every(t => {
      const cut = t.tenant === s.affectedTenant;
      return t.tenant.length > 0 && ticks(t.port, t.framesDuringHold) && t.port > 0 && t.privateCut === cut &&
        (cut ? t.framesDuringHold === 0 : t.framesDuringHold > 0 && t.interruptions === 0);
    });
}

// End's allowance follows the last answer before End on this tunnel, never another tenant's pause.
function teardown(s: Soak): boolean {
  if (!ticks(s.end, s.normalBudget, s.pausedBudget) || !s.normalBudget || s.pausedBudget < s.normalBudget ||
      s.remainingStreams !== 0 || s.remainingPushes !== 0) return false;
  const ports = new Set(s.tunnels.map(t => t.port));
  if (ports.size !== s.tunnels.length) return false;
  const last = new Map<number, Reply>();
  let previous = 0, latest = 0, reordered = false;
  for (const r of s.log) {
    if (!ticks(r.arrived, r.answered, r.retryAfter) || r.arrived < previous || r.answered < r.arrived ||
        !ports.has(r.port)) return false;
    previous = r.arrived;
    reordered ||= r.answered < latest;
    latest = Math.max(latest, r.answered);
    if (r.answered <= s.end && r.answered >= (last.get(r.port)?.answered ?? 0)) last.set(r.port, r);
  }
  return reordered && s.log.some(r => r.status === 'unknown') && s.log.some(r => r.status === 429 && r.retryAfter > 0) &&
    s.tunnels.every(t => {
      const reply = last.get(t.port);
      if (!reply) return false;
      const paused = reply.status === 429 && reply.answered + reply.retryAfter > s.end;
      return ticks(t.darkAt) && t.darkAt >= s.end && t.darkAt - s.end <= (paused ? s.pausedBudget : s.normalBudget);
    });
}

function recovered(s: Soak): boolean {
  if (!ticks(s.stopped, s.continued, s.recoverBy) || s.extraPresses !== 0 || !s.tunnels.some(t =>
    t.blind && t.word === 'unknown' && s.tunnels.some(peer => peer.tenant === t.tenant && !peer.blind))) return false;
  return s.tunnels.every(t => {
    if (!ticks(t.cutAt, t.resumedAt) || t.cutAt <= s.stopped || t.cutAt >= s.continued ||
        t.resumedAt < s.continued || t.resumedAt > s.recoverBy || t.privateLatched || t.word === 'private' ||
        t.beforePush !== 'permitted') return false;
    // The first rebind must wait for all private-capable siblings, including after a second cut.
    return t.blind || ((t.word === 'live' || t.word === 'offline') && ticks(t.readAt) && t.readAt >= t.cutAt &&
      s.tunnels.every(peer => peer.tenant !== t.tenant || t.readAt <= peer.resumedAt));
  });
}

// Synthetic ticks, port labels and room keys only. These are self-test inputs, never provider defaults.
const poll: Read = { host: 'one', room: 'a', reader: 'first', via: 'room-reader', purpose: 'poll', start: 10, finish: 11, retryAfter: 0 };
const tunnel: Tunnel = { tenant: 'a', port: 1, privateCut: true, framesDuringHold: 0, interruptions: 1, darkAt: 150,
  cutAt: 210, resumedAt: 250, blind: false, word: 'live', readAt: 245, privateLatched: false, beforePush: 'permitted' };
const sample: MultistreamEvidence = {
  launch: { closedBeforeSetsid: [3, 4, 5, 6, 7, 8, 9], spoolBacking: 'disk', cleanup: ['EXIT', 'INT', 'TERM'] },
  traffic: { activeFrom: 10, idleFrom: 50, cadence: 10, window: 20, hostLimit: 2, reads: [
    poll, { ...poll, start: 20, finish: 22, retryAfter: 10, purpose: 'before-action' },
    { ...poll, room: 'b', reader: 'second', start: 32, finish: 33 },
  ] },
  identity: { loginOnly: ['member'], cookies: [{ name: 'guest', expires: 20 }, { name: 'analytics', expires: 30 }],
    now: 10, signedIn: false, jarSignedIn: true, saved: false, liveRevision: 3, jarRevision: 2, hydrated: false },
  cutoff: { target: 'a/tab', acknowledgedFor: 'a/tab', verifiedAt: 1, admittedAt: 2,
    normal: ['tracks-stopped', 'peers-closed', 'blank', 'close', 'target-gone'],
    stuckTab: ['close', 'target-present', 'SIGKILL', 'browser-exit'],
    frozenController: ['external-pidfd-armed', 'SIGSTOP', 'heartbeat-lost', 'SIGKILL', 'browser-exit'] },
  mutation: { returnedAt: 10, since: 10, readStarted: 10, rearmedUntil: 80, patch: {}, storedUntil: 80 },
  soak: { affectedTenant: 'a', end: 100, normalBudget: 30, pausedBudget: 50, remainingPushes: 0, remainingStreams: 0,
    stopped: 200, continued: 240, recoverBy: 250, extraPresses: 0,
    tunnels: [tunnel, { ...tunnel, port: 2, blind: true, word: 'unknown', readAt: 0, darkAt: 130 },
      { ...tunnel, tenant: 'b', port: 3, privateCut: false, framesDuringHold: 5, interruptions: 0, darkAt: 130 }],
    log: [
      { port: 1, arrived: 70, answered: 90, status: 429, retryAfter: 30 },
      { port: 2, arrived: 75, answered: 80, status: 'unknown', retryAfter: 0 },
      { port: 3, arrived: 85, answered: 95, status: 'ok', retryAfter: 0 },
    ] },
};

type Guard = (state: MultistreamEvidence) => boolean;
function vaccine(id: string, invariant: string, fault: Partial<MultistreamEvidence>, accepts: Guard): ScarVaccine<MultistreamEvidence> {
  return { id: 'VAC-' + id, scarOrigin: id, invariant, fixedFixture: sample,
    brokenFixture: { ...sample, ...fault }, check: state => ({ ok: accepts(state) }) };
}

export const multistreamVaccines: readonly ScarVaccine<MultistreamEvidence>[] = [
  vaccine('STREAM-021', 'Detach SSH descriptors before setsid and clean disk-backed build spools',
    { launch: { ...sample.launch, closedBeforeSetsid: [3, 4, 5, 6, 7, 8] } },
    ({ launch: l }) => [3, 4, 5, 6, 7, 8, 9].every(fd => l.closedBeforeSetsid.includes(fd)) &&
      l.spoolBacking === 'disk' && ['EXIT', 'INT', 'TERM'].every(signal => l.cleanup.includes(signal))),
  vaccine('STREAM-022', 'Pace polls and pre-action reads through one room reader within the host budget',
    { traffic: { ...sample.traffic, idleFrom: 32 } }, s => paced(s.traffic)),
  vaccine('STREAM-023', 'Count login-only metadata and preserve signed jars and newer live revisions',
    { identity: { ...sample.identity, saved: true } }, s => identitySafe(s.identity)),
  vaccine('STREAM-024', 'Admit the bound publisher only after normal, stuck-tab and frozen-controller cutoff drills',
    { cutoff: { ...sample.cutoff, frozenController: [] } }, s => cutoffProved(s.cutoff)),
  vaccine('STREAM-025', 'Start proof after the mutation returns and preserve omitted JSONB deadlines',
    { mutation: { ...sample.mutation, since: 9 } }, s => fresh(s.mutation)),
  vaccine('STREAM-026', 'Isolate tenants, judge lagged replies and recover after a cut with a blind sibling',
    { soak: { ...sample.soak, log: sample.soak.log.toReversed() } }, s => isolated(s.soak) && teardown(s.soak) && recovered(s.soak)),
];

/** Run against measured evidence. Both self-tests and observed behavior must pass. */
export function runMultistreamGate(evidence: MultistreamEvidence): VaccineSuiteReport {
  return runVaccineSuite(multistreamVaccines, evidence);
}
