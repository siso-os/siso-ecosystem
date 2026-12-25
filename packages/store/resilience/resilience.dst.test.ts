// Three proofs of the two kernels, each with planted mistakes it must catch.
//   every state   all states the kernel can reach in a small configuration, with every event in each: the invariants hold on every edge
//   every stop    a shell around the kernel is stopped, left without an answer and refused after each act, twice in a row (packages/dst)
//   every order   late closes against new sockets, and two workers on one write, in every order
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnswerLost, ActFailed, everyOrder, everyStop, type Life, type Program } from '../../dst/index.ts';
import {
  durableRelay, isFlowing, relayConfig, startRelay, stepRelay, startLane, startWrite, stepWrite, writeConfig,
  type DurableRelay, type ExternalOutcome, type Lane, type RelayEvent, type RelayState, type RelayStep, type WriteEvent, type WritePolicy,
  type WriteState, type WriteStep,
} from './index.ts';

/** Every state from `first`, by `key`; `edges` gives the events of a state, `next` checks one edge and returns where it goes. */
function everyState<S, E>(first: S, key: (s: S) => string, edges: (s: S) => readonly E[], next: (s: S, e: E) => S): { states: number; edges: number } {
  const seen = new Set([key(first)]), queue = [first];
  let walked = 0;
  for (let i = 0; i < queue.length; i++) {
    const s = queue[i];
    if (s === undefined) break;
    for (const e of edges(s)) {
      walked++;
      const to = next(s, e), k = key(to);
      if (!seen.has(k)) { seen.add(k); queue.push(to); }
      assert.ok(seen.size < 200_000, 'the state space is not finite: a field is missing from the key');
    }
  }
  return { states: seen.size, edges: walked };
}

// ---- the relay ----------------------------------------------------------------------------------------------------------------------

const RELAY = relayConfig({ maxBufferedBytes: 3, maxStallMs: 3, refusalLimit: 2 });
type StepRelay = (s: RelayState, e: RelayEvent) => RelayStep;
const relay: StepRelay = (s, e) => stepRelay(s, e, RELAY);
interface RelayAt { readonly s: RelayState; readonly now: number }

const age = (now: number, at: number): number => Math.min(RELAY.maxStallMs, now - at);
/** Two states with the same key behave the same: epochs, versions and times count only against each other. */
const relayKey = ({ s, now }: RelayAt): string => JSON.stringify([
  s.verdict, s.live, s.bufferedBytes, s.refusedCount, s.held, s.dialedWith === s.credentials, s.delivered,
  s.live ? age(now, s.lastDrainAt) : 0, s.delivered ? age(now, s.deliveredAt) : 0,
]);
function relayEvents({ s, now: before }: RelayAt): RelayEvent[] {
  return [0, 1, RELAY.maxStallMs].flatMap((passed): RelayEvent[] => {
    const now = before + passed;
    return [
      { kind: 'dial', now }, { kind: 'tick', now },
      ...[0, 1, 2, 4].map((bytes): RelayEvent => ({ kind: 'source-bytes', bytes, now })),
      ...[s.epoch - 1, s.epoch, s.epoch + 1].flatMap((epoch): RelayEvent[] => [
        { kind: 'accepted', epoch, now }, { kind: 'refused', epoch, now }, { kind: 'closed', epoch, now },
        ...[0, 1, 9].map((bytes): RelayEvent => ({ kind: 'drained', epoch, bytes, now })),
      ]),
      { kind: 'credentials-rotated', version: s.credentials, now }, { kind: 'credentials-rotated', version: s.credentials + 1, now },
    ];
  });
}
function relayEdge(step: StepRelay): (at: RelayAt, e: RelayEvent) => RelayAt {
  return ({ s, now: before }, e) => {
    const { state: t, action: a } = step(s, e);
    const mine = !('epoch' in e) || (s.live && e.epoch === s.epoch);
    assert.ok(t.bufferedBytes <= RELAY.maxBufferedBytes, 'bounded: more bytes wait than maxBufferedBytes');
    if (e.kind === 'tick' || e.kind === 'source-bytes') {
      const waits = t.live && (t.verdict === 'connecting' || t.bufferedBytes > 0);
      assert.ok(!waits || e.now - t.lastDrainAt < RELAY.maxStallMs, 'stall: a socket without progress was kept');
    }
    if (e.kind === 'source-bytes') assert.deepEqual(durableRelay(t), durableRelay(s), 'loopback: source bytes changed the refusals, the hold or the epoch');
    if (!mine) assert.deepEqual(t, s, 'stale: an event of another socket changed the state');
    if (a.kind === 'open') assert.ok(!s.live && !s.held && a.epoch === s.epoch + 1 && t.epoch === a.epoch, 'one socket: dialled with a live one, or on hold');
    if (a.kind === 'write') assert.ok(s.live && s.verdict === 'open' && a.epoch === s.epoch, 'write: bytes for no open upstream');
    assert.equal(t.held, t.refusedCount >= RELAY.refusalLimit, 'hold: not exactly at the limit');
    if (s.held && e.kind !== 'credentials-rotated') assert.ok(t.held, 'hold: it ended without new credentials');
    if (t.refusedCount < s.refusedCount) assert.ok(e.kind === 'drained' || e.kind === 'credentials-rotated', 'refusals: not cleared by the remote');
    if (s.live && !t.live && e.kind !== 'closed') assert.ok(a.kind === 'destroy' && a.epoch === s.epoch, 'teardown: let go of a socket that still pushes');
    if (isFlowing(t, e.now, RELAY) && !isFlowing(s, before, RELAY)) assert.equal(e.kind, 'drained', 'flowing: said of something else than drained bytes');
    if (e.kind === 'drained' && (e.bytes === 0 || s.bufferedBytes === 0)) assert.deepEqual(t, s, 'empty drain: no byte left, and it counted as progress');
    if (e.kind === 'source-bytes' && s.bufferedBytes > 0 && t.live) assert.equal(t.lastDrainAt, s.lastDrainAt, 'stall: more source bytes put the clock back');
    if (e.kind === 'credentials-rotated' && e.version === s.credentials) assert.deepEqual(t, s, 'hold: the same credentials again ended it');
    if (!t.live) assert.ok(!isFlowing(t, e.now, RELAY), 'flowing: with no upstream');
    return { s: t, now: e.now };
  };
}
const everyRelayState = (step: StepRelay): { states: number; edges: number } =>
  everyState<RelayAt, RelayEvent>({ s: startRelay(), now: 0 }, relayKey, relayEvents, relayEdge(step));

test('relay, every state: bounded, held at the limit, one socket, flowing from drained bytes only', (t) => {
  const r = everyRelayState(relay);
  assert.ok(r.states >= 50 && r.edges > r.states * 50, `the walk saw too little: ${JSON.stringify(r)}`);
  t.diagnostic(`relay: ${r.states} states, ${r.edges} edges`);
});

test('relay, planted: each mistake is caught by the invariant that names it', () => {
  const plant = (kind: RelayEvent['kind'], wrong: (s: RelayState, e: RelayEvent, right: RelayStep) => RelayStep): StepRelay =>
    (s, e) => (e.kind === kind ? wrong(s, e, relay(s, e)) : relay(s, e));
  const planted: readonly (readonly [RegExp, StepRelay])[] = [
    [/^loopback:/, plant('source-bytes', (_s, _e, r) => ({ ...r, state: { ...r.state, refusedCount: 0, held: false } }))],
    [/^stale:/, plant('closed', (s, _e, r) => ({ ...r, state: { ...s, live: false, bufferedBytes: 0, delivered: false, verdict: 'dropped' } }))],
    [/^bounded:/, plant('source-bytes', (s, e, r) => (e.kind === 'source-bytes' && r.action.kind === 'destroy' && r.action.reason === 'overflow'
      ? { state: { ...s, bufferedBytes: s.bufferedBytes + e.bytes }, action: { kind: 'write', epoch: s.epoch } } : r))],
    [/^stall:/, plant('tick', (s) => ({ state: s, action: { kind: 'none' } }))],
    [/^one socket:/, plant('dial', (s, e) => relay({ ...s, live: false, held: false }, e))],
    [/^flowing:/, plant('accepted', (s, e, r) => (r.state === s ? r : { ...r, state: { ...r.state, delivered: true, deliveredAt: e.now } }))],
    [/^teardown:/, plant('refused', (_s, _e, r) => ({ ...r, action: { kind: 'none' } }))],
  ];
  for (const [names, step] of planted) assert.throws(() => everyRelayState(step), (e: Error) => names.test(e.message), String(names));
});

interface Socket { readonly epoch: number; open: boolean }
interface RelayWorld {
  now: number; key: number; disk: DurableRelay | null; sockets: Socket[]; refusals: number; delivered: number; lives: number; mostOpen: number;
}
const relayWorld = (): RelayWorld => ({ now: 0, key: 0, disk: null, sockets: [], refusals: 0, delivered: 0, lives: 0, mostOpen: 0 });
/** Key 0 is refused, key 1 is taken. The person rotates it when the relay holds. */
const relayShell = (saves: boolean): Program<RelayWorld> => ({
  world: relayWorld, clone: (w) => ({ ...w, sockets: w.sockets.map((k) => ({ ...k })) }),
  start: async (w, life: Life) => {
    for (const s of w.sockets) s.open = false; // the process that owned them is gone
    w.lives++;
    const disk = life.on({ load: async () => w.disk, save: async (d: DurableRelay) => { w.disk = d; } }, 'disk');
    const net = life.on({
      dial: async (epoch: number) => {
        w.sockets.push({ epoch, open: true });
        w.mostOpen = Math.max(w.mostOpen, w.sockets.filter((s) => s.open).length);
        if (w.key === 0) w.refusals++;
        return w.key === 0 ? 'refused' as const : 'accepted' as const;
      },
      push: async (_epoch: number, bytes: number) => { w.delivered += bytes; return bytes; },
      destroy: async (epoch: number) => { for (const s of w.sockets) if (s.epoch === epoch) s.open = false; },
    }, 'net');
    const person = life.on({ rotate: async () => { w.key = 1; return w.key; } }, 'person');
    let s = startRelay(await disk.load() ?? undefined);
    const tell = (e: RelayEvent): RelayStep['action'] => { const r = relay(s, e); s = r.state; return r.action; };
    const save = async (): Promise<void> => { if (saves) await disk.save(durableRelay(s)); };
    for (let turn = 0; turn < 12 && !isFlowing(s, w.now, RELAY); turn++) {
      w.now++;
      assert.equal(tell({ kind: 'source-bytes', bytes: 2, now: w.now }).kind, 'discard');
      const a = tell({ kind: 'dial', now: w.now });
      if (a.kind === 'hold') { tell({ kind: 'credentials-rotated', version: await person.rotate(), now: w.now }); await save(); }
      if (a.kind !== 'open') continue;
      await save();
      const { epoch } = a, answer = await net.dial(epoch);
      const then = tell({ kind: answer, epoch, now: w.now });
      if (answer === 'refused') await save();
      if (then.kind === 'destroy') { await net.destroy(then.epoch); continue; }
      if (tell({ kind: 'source-bytes', bytes: 2, now: w.now }).kind === 'write') tell({ kind: 'drained', epoch, bytes: await net.push(epoch, 2), now: w.now });
    }
    assert.ok(isFlowing(s, w.now, RELAY), 'the relay never came up');
  },
  holds: (w) => {
    assert.ok(w.refusals <= RELAY.refusalLimit + w.lives - 1, `a refused key was tried ${w.refusals} times in ${w.lives} lives`);
    assert.equal(w.mostOpen, 1, 'two pushes at once');
    assert.ok(w.delivered > 0, 'nothing was delivered');
  },
});

test('relay, every stop: a crash costs at most one more dial of a refused key, and never a second push', async (t) => {
  const r = await everyStop(relayShell(true));
  assert.ok(r.runs > 300, `only ${r.runs} runs`);
  t.diagnostic(`relay: ${r.runs} crash runs over ${r.acts.length} acts`);
});
test('relay, every stop, planted: a shell that forgets the refusals gives a refused key a fresh budget after each crash', async () => {
  await assert.rejects(everyStop(relayShell(false)), /a refused key was tried 4 times in 2 lives/);
});

/** The loopback feeds, the remote answers and drains, closes come late, and the clock runs: every order, `depth` long. */
async function relayOrders(step: StepRelay, depth: number): Promise<number> {
  return everyOrder(async (pick) => {
    let s = startRelay(), now = 0, last = '';
    const pushing = new Set<number>(), closes: number[] = [];
    const tell = (e: RelayEvent): void => {
      const { state, action } = step(s, e);
      s = state;
      if (action.kind === 'open') pushing.add(action.epoch);
      if (action.kind === 'destroy' && pushing.delete(action.epoch)) closes.push(action.epoch);
      assert.ok(pushing.size <= 1, `two pushes at once: ${[...pushing].join(', ')} after ${last}`);
      assert.equal(s.live, pushing.has(s.epoch), `the state and the sockets disagree after ${last}`);
    };
    for (let i = 0; i < depth; i++) {
      const can: (readonly [string, () => void])[] = [
        ['dial', () => { tell({ kind: 'dial', now }); }],
        ['feed', () => { tell({ kind: 'source-bytes', bytes: 2, now }); }],
        ['stall', () => { now += RELAY.maxStallMs; tell({ kind: 'tick', now }); }],
      ];
      const late = closes[0], up = s.epoch;
      if (late !== undefined) can.push(['late close', () => { closes.shift(); tell({ kind: 'closed', epoch: late, now }); }]);
      if (pushing.has(up)) {
        can.push(['accept', () => { tell({ kind: 'accepted', epoch: up, now }); }], ['refuse', () => { tell({ kind: 'refused', epoch: up, now }); }],
          ['drop', () => { pushing.delete(up); tell({ kind: 'closed', epoch: up, now }); }]);
      }
      const chosen = can[pick(can.length)];
      assert.ok(chosen);
      last = chosen[0];
      chosen[1]();
    }
  });
}
test('relay, every order: a late close never ends the new connection and no order opens two', async (t) => {
  const orders = await relayOrders(relay, 6);
  assert.ok(orders > 5_000, `only ${orders} orders`);
  t.diagnostic(`relay: ${orders} orders`);
});
test('relay, every order, planted: a close without its epoch ends the new connection', async () => {
  const blind: StepRelay = (s, e) => relay(s, e.kind === 'closed' ? { ...e, epoch: s.epoch } : e);
  await assert.rejects(relayOrders(blind, 6), (e: Error) => e.cause instanceof Error && /disagree after late close/.test(e.cause.message));
});

// ---- the write ----------------------------------------------------------------------------------------------------------------------

const WRITE = writeConfig({ burst: 2, perMs: 4, cooldownMs: 3, settleMs: 1, maxAttempts: 3 });
type StepWrite = (w: WriteState, l: Lane, e: WriteEvent) => WriteStep;
const write: StepWrite = (w, l, e) => stepWrite(w, l, e, WRITE);
/** `owed`: sent, and the remote was not read since. `drifted`: the site's shape was seen to have changed. */
interface WriteAt { readonly w: WriteState; readonly l: Lane; readonly now: number; readonly owed: boolean; readonly drifted: boolean }

const ALL: readonly ExternalOutcome[] = ['ok', 'rate-limited', 'signed-out', 'challenge', 'shape-drift', 'not-found', 'unknown-in-flight'];
const writeKey = ({ w, l, now, owed, drifted }: WriteAt): string => JSON.stringify([
  w.phase, w.route, w.attempts, Math.max(0, w.notBefore - now), l.units, Math.min(WRITE.perMs, now - l.at),
  Math.max(0, l.pausedUntil - now), l.blocked, owed, drifted,
]);
function writeEvents({ w, now: before }: WriteAt): WriteEvent[] {
  return [0, 1, WRITE.perMs].flatMap((passed): WriteEvent[] => {
    const now = before + passed;
    return [
      { kind: 'go', now }, { kind: 'cleared', now }, { kind: 'restarted', now },
      ...(['applied', 'absent', 'unknown'] as const).map((found): WriteEvent => ({ kind: 'read-back', found, now })),
      ...ALL.flatMap((outcome): WriteEvent[] => [
        { kind: 'outcome', attempt: w.attempts, outcome, now }, { kind: 'outcome', attempt: w.attempts - 1, outcome, now },
      ]),
    ];
  });
}
function writeEdge(step: StepWrite): (at: WriteAt, e: WriteEvent) => WriteAt {
  return ({ w, l, owed, drifted }, e) => {
    const { write: v, lane: m, action: a } = step(w, l, e);
    if (a.kind === 'send') {
      assert.ok(!(owed && w.policy === 'one-shot'), 'one-shot: sent again and nobody read the remote');
      assert.ok(e.now >= l.pausedUntil && e.now >= w.notBefore, 'pause: sent before it was over');
      assert.ok(!l.blocked, 'blocked: sent past a sign-in or a challenge');
      assert.ok(v.attempts === w.attempts + 1 && v.attempts <= WRITE.maxAttempts, 'attempts: more than allowed');
      assert.ok(m.units >= 0 && m.units <= WRITE.burst * WRITE.perMs - WRITE.perMs, 'bucket: a send took no token');
      assert.ok(a.route === 'light' || drifted, 'fallback: the page was opened and the shape had not changed');
      assert.equal(w.phase, 'ready', 'in flight: sent a second time');
    }
    if (w.phase === 'verify' && e.now < w.notBefore) assert.equal(v.phase, 'verify', 'settle: believed before the send could have landed');
    if (e.kind === 'outcome' && e.attempt !== w.attempts) assert.deepEqual([v, m], [w, l], 'stale: an answer to an earlier send was taken');
    if (l.blocked && !m.blocked) assert.equal(e.kind, 'cleared', 'blocked: it ended without a person');
    if (w.phase === 'done' || w.phase === 'failed') assert.equal(v.phase, w.phase, 'the end: a finished write went on');
    const absent = e.kind === 'read-back' && w.phase === 'verify' && v.phase === 'ready';
    return {
      w: v, l: m, now: e.now, owed: a.kind === 'send' || (owed && !absent),
      drifted: drifted || (e.kind === 'outcome' && e.outcome === 'shape-drift' && w.phase === 'in-flight' && e.attempt === w.attempts),
    };
  };
}
const everyWriteState = (policy: WritePolicy, step: StepWrite): { states: number; edges: number } =>
  everyState<WriteAt, WriteEvent>(
    { w: startWrite(policy), l: startLane(0, WRITE), now: 0, owed: false, drifted: false }, writeKey, writeEvents, writeEdge(step),
  );

test('write, every state: a one-shot is sent again only after a read-back, the page opens for drift only, pauses and stops hold', (t) => {
  for (const policy of ['one-shot', 'idempotent'] as const) {
    const r = everyWriteState(policy, write);
    assert.ok(r.states >= 100 && r.edges > r.states * 20, `the walk saw too little: ${JSON.stringify(r)}`);
    t.diagnostic(`write ${policy}: ${r.states} states, ${r.edges} edges`);
  }
});

test('write, planted: each mistake is caught by the invariant that names it', () => {
  /** Answers one outcome as if it had been another. */
  const reads = (from: ExternalOutcome, as: ExternalOutcome): StepWrite =>
    (w, l, e) => write(w, l, e.kind === 'outcome' && e.outcome === from ? { ...e, outcome: as } : e);
  const planted: readonly (readonly [RegExp, StepWrite])[] = [
    [/^one-shot:/, (w, l, e) => { const r = write({ ...w, policy: 'idempotent' }, l, e); return { ...r, write: { ...r.write, policy: w.policy } }; }],
    [/^one-shot:/, (w, l, e) => (e.kind === 'restarted' && w.phase === 'in-flight'
      ? { write: { ...w, phase: 'ready' }, lane: l, action: { kind: 'none' } } : write(w, l, e))],
    [/^fallback:/, reads('rate-limited', 'shape-drift')],
    [/^fallback:/, reads('challenge', 'shape-drift')],
    [/^pause:/, (w, l, e) => (e.kind === 'go' ? write({ ...w, notBefore: 0 }, { ...l, pausedUntil: 0 }, e) : write(w, l, e))],
    [/^blocked:/, (w, l, e) => write(w, e.kind === 'go' ? { ...l, blocked: false } : l, e)],
    [/^bucket:/, (w, l, e) => {
      const r = write(w, l, e);
      return r.action.kind === 'send' ? { ...r, lane: { ...r.lane, units: r.lane.units + WRITE.perMs } } : r;
    }],
    [/^stale:/, (w, l, e) => write(w, l, e.kind === 'outcome' ? { ...e, attempt: w.attempts } : e)],
  ];
  for (const [names, step] of planted) assert.throws(() => everyWriteState('one-shot', step), (e: Error) => names.test(e.message), String(names));
});

interface Reply { readonly outcome: ExternalOutcome; readonly applies: boolean }
interface Kept { readonly w: WriteState; readonly l: Lane }
interface WriteWorld {
  now: number; disk: Kept | null; script: Reply[]; applied: number; pageBeforeDrift: number; drifted: boolean; owed: boolean; blind: number;
}
const writeWorld = (script: readonly Reply[]) => (): WriteWorld =>
  ({ now: 0, disk: null, script: [...script], applied: 0, pageBeforeDrift: 0, drifted: false, owed: false, blind: 0 });
const LONG = writeConfig({ ...WRITE, maxAttempts: 9 });
/** `early`: saves before it sends, as the kernel asks. */
const writeShell = (policy: WritePolicy, script: readonly Reply[], early = true): Program<WriteWorld> => ({
  world: writeWorld(script), clone: (w) => ({ ...w, script: [...w.script] }), // what is on the disk is replaced, never changed
  start: async (w, life: Life) => {
    const disk = life.on({ load: async () => w.disk, save: async (k: Kept) => { w.disk = k; } }, 'disk');
    const remote = life.on({
      send: async (route: string) => {
        const reply = w.script.shift() ?? { outcome: 'ok', applies: true };
        if (w.owed) w.blind++;
        w.owed = true;
        if (route === 'page' && !w.drifted) w.pageBeforeDrift++;
        if (reply.outcome === 'shape-drift') w.drifted = true;
        if (reply.applies) w.applied = policy === 'idempotent' ? 1 : w.applied + 1;
        return reply.outcome;
      },
      find: async () => { w.owed = false; return w.applied > 0 ? 'applied' as const : 'absent' as const; },
    }, 'remote');
    let k = await disk.load() ?? { w: startWrite(policy), l: startLane(w.now, LONG) };
    const tell = (e: WriteEvent): WriteStep['action'] => { const r = stepWrite(k.w, k.l, e, LONG); k = { w: r.write, l: r.lane }; return r.action; };
    if (life.nth > 0) tell({ kind: 'restarted', now: w.now });
    for (let turn = 0; turn < 60; turn++) {
      const a = tell({ kind: 'go', now: w.now });
      if (a.kind === 'done') return;
      assert.notEqual(a.kind, 'failed', 'the write gave up');
      if (a.kind === 'wait') w.now = a.until;
      if (a.kind === 'read-back') tell({ kind: 'read-back', found: await remote.find(), now: w.now });
      if (a.kind === 'needs-human') tell({ kind: 'cleared', now: w.now });
      if (a.kind === 'send') {
        if (early) await disk.save(k);
        let outcome: ExternalOutcome = 'unknown-in-flight';
        try { outcome = await remote.send(a.route); } catch (e) { if (!(e instanceof AnswerLost || e instanceof ActFailed)) throw e; }
        tell({ kind: 'outcome', attempt: a.attempt, outcome, now: w.now });
        await disk.save(k);
      }
    }
    assert.fail('the write never ended');
  },
  holds: (w) => {
    assert.equal(w.applied, 1, 'the write happened another number of times than once');
    if (policy === 'one-shot') assert.equal(w.blind, 0, 'a one-shot was sent again and nobody read the remote');
    assert.equal(w.pageBeforeDrift, 0, 'the page was opened and the shape had not changed');
  },
});
/** Every answer that is not final, once with the write done behind it and once without; then one after another. */
const SCRIPTS: readonly (readonly Reply[])[] = [
  [], ...(['rate-limited', 'signed-out', 'challenge', 'shape-drift', 'unknown-in-flight'] as const).flatMap((outcome) =>
    [true, false].map((applies): Reply[] => [{ outcome, applies }])),
  [{ outcome: 'unknown-in-flight', applies: false }, { outcome: 'shape-drift', applies: true }],
  [{ outcome: 'shape-drift', applies: false }, { outcome: 'rate-limited', applies: false }],
];

test('write, every stop: exactly once through every answer, crash, lost reply and refused save, two in a row', async (t) => {
  let runs = 0;
  for (const policy of ['one-shot', 'idempotent'] as const) {
    for (const script of SCRIPTS) runs += (await everyStop(writeShell(policy, script))).runs;
  }
  assert.ok(runs > 2_000, `only ${runs} runs`);
  t.diagnostic(`write: ${runs} crash runs over ${SCRIPTS.length * 2} programs`);
});
test('write, every stop, planted: a shell that saves after the send sends a one-shot twice', async () => {
  await assert.rejects(everyStop(writeShell('one-shot', [], false)), /stopped after act 2, remote\.send: the write happened another number of times/);
});

test('write, every order: of two workers on one write one sends, and a lane never passes its bucket or its pause', async (t) => {
  const race = (compares: boolean) => async (pick: (n: number) => number): Promise<void> => {
    const first: Kept = { w: startWrite('one-shot'), l: startLane(0, WRITE) };
    let disk = { version: 0, kept: first }, sends = 0;
    const worker = (): (() => boolean)[] => {
      let seen = disk, step = write(first.w, first.l, { kind: 'go', now: 0 });
      let won = false;
      return [
        () => { seen = disk; step = write(seen.kept.w, seen.kept.l, { kind: 'go', now: 0 }); return step.action.kind === 'send'; },
        () => {
          won = !compares || disk.version === seen.version;
          if (won) disk = { version: seen.version + 1, kept: { w: step.write, l: step.lane } };
          return won;
        },
        () => { sends++; return true; },
      ];
    };
    const left = [worker(), worker()];
    for (;;) {
      const able = left.filter((w) => w.length > 0);
      if (able.length === 0) break;
      const mine = able[pick(able.length)];
      if (mine?.shift()?.() === false) mine.length = 0;
    }
    assert.equal(sends, 1, 'one intent was sent twice');
  };
  const orders = await everyOrder(race(true));
  await assert.rejects(everyOrder(race(false)), (e: Error) => e.cause instanceof Error && /sent twice/.test(e.cause.message));

  // Three writes share one lane; any may be told to slow down at any time.
  const shared = await everyOrder(async (pick) => {
    let lane = startLane(0, WRITE), now = 0;
    const writes = [0, 1, 2].map(() => startWrite('idempotent')), sent: number[] = [];
    for (let i = 0; i < 6; i++) {
      const which = pick(4), w = writes[which];
      if (w === undefined) { now += 1; continue; }
      const e: WriteEvent = w.phase === 'in-flight' ? { kind: 'outcome', attempt: w.attempts, outcome: 'rate-limited', now } : { kind: 'go', now };
      const r = write(w, lane, e);
      if (r.action.kind === 'send') { assert.ok(now >= lane.pausedUntil, 'a pause of the lane held one write only'); sent.push(now); }
      lane = r.lane; writes[which] = r.write;
    }
    assert.ok(sent.filter((at) => at > now - WRITE.perMs).length <= WRITE.burst * 2, 'more sends than the bucket holds');
    for (const at of sent) assert.ok(sent.filter((b) => b === at).length <= WRITE.burst, 'more sends at once than the bucket holds');
  });
  t.diagnostic(`write: ${orders} orders of two workers, ${shared} of three writes on one lane`);
});
