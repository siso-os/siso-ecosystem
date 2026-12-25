import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { forAll, gen } from '../../dst/index.ts';
import {
  EXTERNAL_OUTCOMES, RESILIENCE_CATALOG, UPSTREAM_VERDICTS, capCookies, classifyOutcome, isFlowing, judgeJar, laneKey, mayFallBack, relayConfig,
  startLane, startRelay, startWrite, stepRelay, stepWrite, writeConfig, type HttpEvidence, type RelayEvent, type RelayState,
} from './index.ts';

const RELAY = relayConfig({ maxBufferedBytes: 100, maxStallMs: 1_000, refusalLimit: 2 });
const play = (events: readonly RelayEvent[], from: RelayState = startRelay()): RelayState => events.reduce((s, e) => stepRelay(s, e, RELAY).state, from);
const seen = (h: Partial<HttpEvidence>): HttpEvidence => ({ status: 200, challenged: false, signedOut: false, shapeOk: true, ...h });

test('a refused key holds through loopback bytes and a restart, until the credentials change', () => {
  let s = play([{ kind: 'dial', now: 1 }, { kind: 'refused', epoch: 1, now: 2 }, { kind: 'dial', now: 3 }, { kind: 'refused', epoch: 2, now: 4 }]);
  s = startRelay(play([{ kind: 'source-bytes', bytes: 50, now: 5 }], s));
  assert.deepEqual(stepRelay(s, { kind: 'dial', now: 6 }, RELAY).action, { kind: 'hold' });
  assert.equal(isFlowing(s, 6, RELAY), false);
  s = play([{ kind: 'credentials-rotated', version: 1, now: 7 }], s);
  assert.deepEqual(stepRelay(s, { kind: 'dial', now: 8 }, RELAY).action, { kind: 'open', epoch: 3 });
});

test('a refusal of the key that was replaced does not count against the new one', () => {
  const s = play([{ kind: 'dial', now: 1 }, { kind: 'credentials-rotated', version: 1, now: 2 }, { kind: 'refused', epoch: 1, now: 3 }]);
  assert.deepEqual([s.verdict, s.refusedCount, s.held], ['refused', 0, false]);
});

test('a slow remote ends the socket: by bytes, and by time', () => {
  const open = play([{ kind: 'dial', now: 1 }, { kind: 'accepted', epoch: 1, now: 2 }, { kind: 'source-bytes', bytes: 100, now: 3 }]);
  assert.deepEqual(stepRelay(open, { kind: 'source-bytes', bytes: 1, now: 4 }, RELAY).action, { kind: 'destroy', epoch: 1, reason: 'overflow' });
  assert.deepEqual(stepRelay(open, { kind: 'tick', now: 1_002 }, RELAY).action, { kind: 'none' });
  assert.deepEqual(stepRelay(open, { kind: 'tick', now: 1_003 }, RELAY).action, { kind: 'destroy', epoch: 1, reason: 'stalled' });
  const flows = play([{ kind: 'drained', epoch: 1, bytes: 100, now: 900 }], open);
  assert.deepEqual([isFlowing(open, 4, RELAY), isFlowing(flows, 1_899, RELAY), isFlowing(flows, 1_900, RELAY)], [false, true, false]);
});

test('numbers that would switch a bound off are refused', () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => relayConfig({ ...RELAY, maxBufferedBytes: bad }), /positive integer/);
    assert.throws(() => writeConfig({ burst: bad, perMs: 1, cooldownMs: 0, settleMs: 0, maxAttempts: 1 }), /positive integer/);
  }
  assert.throws(() => stepRelay(startRelay(), { kind: 'source-bytes', bytes: Number.NaN, now: 1 }, RELAY), /whole number/);
  assert.throws(() => stepRelay(startRelay(), { kind: 'tick', now: Number.NaN }, RELAY), /whole milliseconds/);
});

test('outcomes: a refusal is never shape-drift, and what is not known is unknown-in-flight', () => {
  const said = (h: Partial<HttpEvidence>): string => classifyOutcome(seen(h));
  assert.deepEqual([null, 200, 401, 403, 404, 408, 409, 410, 422, 429, 500, 503, 302, Number.NaN].map((status) => said({ status })), [
    'unknown-in-flight', 'ok', 'signed-out', 'challenge', 'not-found', 'unknown-in-flight', 'unknown-in-flight', 'not-found', 'shape-drift',
    'rate-limited', 'unknown-in-flight', 'unknown-in-flight', 'unknown-in-flight', 'unknown-in-flight',
  ]);
  // A sign-in or challenge page often comes with 200 and another shape: it must not open the fallback.
  const other = [{}, { signedOut: true }, { challenged: true }].map((h) => said({ shapeOk: false, ...h }));
  assert.deepEqual(other, ['shape-drift', 'signed-out', 'challenge']);
  assert.equal(said({ status: 429, challenged: true }), 'challenge');
  assert.deepEqual(EXTERNAL_OUTCOMES.filter(mayFallBack), ['shape-drift']);
  assert.equal(new Set<string>([...EXTERNAL_OUTCOMES, ...UPSTREAM_VERDICTS]).size, 11);
});

test('a lane refills exactly, waits as long as the site says, and does not trust a clock that goes back', () => {
  const c = writeConfig({ burst: 3, perMs: 1_000, cooldownMs: 50, settleMs: 0, maxAttempts: 5 });
  let lane = startLane(0, c);
  for (let i = 0; i < 3; i++) lane = stepWrite(startWrite('idempotent'), lane, { kind: 'go', now: 0 }, c).lane;
  const w = startWrite('idempotent'), at = (now: number): unknown => stepWrite(w, lane, { kind: 'go', now }, c).action;
  assert.deepEqual([at(0), at(333), at(334)], [{ kind: 'wait', until: 334 }, { kind: 'wait', until: 334 }, { kind: 'send', route: 'light', attempt: 1 }]);
  const flight = stepWrite(w, lane, { kind: 'go', now: 334 }, c);
  const slow = stepWrite(flight.write, flight.lane, { kind: 'outcome', attempt: 1, outcome: 'rate-limited', now: 400, retryAfterMs: 9_000 }, c);
  assert.deepEqual(stepWrite(startWrite('one-shot'), slow.lane, { kind: 'go', now: 401 }, c).action, { kind: 'wait', until: 9_400 });
  assert.equal(stepWrite(w, { ...lane, at: 5_000 }, { kind: 'go', now: 10 }, c).action.kind, 'wait');
});

test('what stops one write stops the others on its lane: a challenge, and an empty bucket', () => {
  const c = writeConfig({ burst: 3, perMs: 100, cooldownMs: 10, settleMs: 0, maxAttempts: 5 });
  const sent = stepWrite(startWrite('one-shot'), startLane(0, c), { kind: 'go', now: 0 }, c);
  const after = (outcome: 'challenge' | 'rate-limited' | 'unknown-in-flight') =>
    stepWrite(sent.write, sent.lane, { kind: 'outcome', attempt: 1, outcome, now: 0 }, c);
  const { lane } = after('challenge'), asks = after('unknown-in-flight').write;
  for (const w of [startWrite('idempotent'), asks]) assert.deepEqual(stepWrite(w, lane, { kind: 'go', now: 500 }, c).action, { kind: 'needs-human' });
  const open = stepWrite(startWrite('idempotent'), lane, { kind: 'cleared', now: 500 }, c);
  assert.equal(stepWrite(open.write, open.lane, { kind: 'go', now: 500 }, c).action.kind, 'send');
  // The pause is over at 10, but the site just said that the bucket was too generous: it starts empty.
  assert.deepEqual(stepWrite(startWrite('idempotent'), after('rate-limited').lane, { kind: 'go', now: 10 }, c).action, { kind: 'wait', until: 34 });
});

test('a page that drifted as well ends an idempotent write; a one-shot is read back first', () => {
  const c = writeConfig({ burst: 9, perMs: 1, cooldownMs: 0, settleMs: 0, maxAttempts: 9 });
  const drift = (policy: 'idempotent' | 'one-shot') => stepWrite(
    { ...startWrite(policy), phase: 'in-flight', route: 'page', attempts: 2 }, startLane(0, c),
    { kind: 'outcome', attempt: 2, outcome: 'shape-drift', now: 0 }, c,
  ).write.phase;
  assert.deepEqual([drift('idempotent'), drift('one-shot')], ['failed', 'verify']);
});

test('lane keys of different pairs never meet', () => {
  const word = gen.string('a",[]\\ ', 4);
  forAll((rng) => [word(rng), word(rng), word(rng), word(rng)] as const,
    ([a, b, x, y]) => (laneKey(a, b) === laneKey(x, y)) === (a === x && b === y), { runs: 2_000, seed: 7 });
});

test('an authenticated jar is replaced only by proof of a sign-in where guests get cookies too', () => {
  const jar = (signedIn: 'confirmed' | 'denied' | 'unknown') => ({ hasSessionCookie: true, signedIn });
  assert.deepEqual(judgeJar('authenticated', jar('unknown'), true), { store: false });
  assert.deepEqual(judgeJar('authenticated', jar('denied'), false), { store: false });
  assert.deepEqual(judgeJar('authenticated', jar('confirmed'), true), { store: true, as: 'authenticated' });
  assert.deepEqual(judgeJar('authenticated', jar('unknown'), false), { store: true, as: 'authenticated' });
  assert.deepEqual(judgeJar('none', jar('unknown'), true), { store: true, as: 'guest' });
  assert.deepEqual(judgeJar('authenticated', { hasSessionCookie: false, signedIn: 'unknown' }, false), { store: false });
});

test('the cookie cap never cuts a cookie that signs in, and refuses when it would have to', () => {
  const names = { auth: ['sid', 'uid'], csrf: ['csrf'] };
  forAll(gen.array(gen.oneOf(['a', 'b', 'c', 'csrf', 'sid', 'uid']), 12), (list) => {
    const cookies = list.map((name, at) => ({ name, at })), needed = cookies.filter((c) => c.name.length > 1);
    const r = capCookies(cookies, 4, names);
    if (!r.ok) return needed.length > 4;
    const rest = r.value.filter((c) => c.name.length === 1).map((c) => c.at);
    return needed.length <= 4 && needed.every((c) => r.value.includes(c)) && r.value.length === Math.min(4, cookies.length)
      && rest.every((at, i) => i === 0 || at > (rest[i - 1] ?? at));
  }, { runs: 2_000, seed: 11 });
  assert.deepEqual(capCookies([{ name: 'x' }, { name: 'csrf' }, { name: 'sid' }], 2, names), { ok: true, value: [{ name: 'sid' }, { name: 'csrf' }] });
  assert.equal(capCookies([{ name: 'sid' }], 0, names).ok, false);
});

test('the catalog names modules that exist, and each class once', () => {
  const classes = RESILIENCE_CATALOG.flatMap((g) => g.classes);
  assert.equal(new Set(classes).size, classes.length);
  for (const g of RESILIENCE_CATALOG) assert.ok(existsSync(join(import.meta.dirname, '../../..', g.module)), g.module);
});
