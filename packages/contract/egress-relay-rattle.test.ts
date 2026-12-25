// SPDX-License-Identifier: MIT
// Catches: a relay that dials on a key that was refused too often, says that it flows before the remote took a byte, keeps bytes without end, or
// lets a late event of an old socket touch the new one. egress-relay-core/ holds the rule in Rattle, proved; egress-relay.wasm is the same source
// for every machine and states.bin its answer to all that can happen to a small relay. Here both answer as the store's own guard does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  isFlowing, relayConfig, startRelay, stepRelay, type RelayAction, type RelayConfig, type RelayEvent, type RelayState,
} from '../store/resilience/index.ts';
import { InvariantError } from './assert.ts';
import { askRelayCore, relayQuestion, stepProvedRelay } from './egress-relay-rattle.ts';

/** sha256 of the proved program's answers to `walk(6000, 1)`. Where it runs (Linux x64) it is asked again. */
const PROVED = 'a2e681198460924f5396a1ea4447f00e57747a907cd176db907d504d29cbd545';
const CORE = join(import.meta.dirname, '../formal/egress-relay-core');
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(CORE, 'egress-relay-linux-x64') : null;
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT;
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const by = (program: string, input: number[]): Uint8Array => spawnSync(program, { input: Uint8Array.from(input), maxBuffer: 1 << 26 }).stdout;

interface Asked { readonly s: RelayState; readonly e: RelayEvent; readonly c: RelayConfig }
/** A walk by the store's guard: small numbers, where every limit is met often, or some near the largest that a number can be. */
function walk(steps: number, start: number): Asked[] {
  let seed = start;
  const dice = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
  const all: Asked[] = [];
  while (all.length < steps) {
    const far = dice(4) === 0 ? Number.MAX_SAFE_INTEGER - 1000 : 0;
    const c = relayConfig({ maxBufferedBytes: 1 + dice(9), maxStallMs: 1 + dice(7), refusalLimit: 1 + dice(3) });
    let s = startRelay({ epoch: far, refusedCount: dice(2), held: dice(9) === 0, credentials: far }), now = far;
    for (let k = 0; k < 40; k += 1) {
      now = Math.max(far, now + dice(5) - (dice(6) === 0 ? 3 : 0));
      const epoch = Math.max(0, s.epoch - (dice(4) === 0 ? 1 : 0)), bytes = dice(8), version = Math.max(0, s.credentials + dice(3) - 1);
      const events: readonly RelayEvent[] = [
        { kind: 'dial', now }, { kind: 'dial', now }, { kind: 'accepted', epoch, now }, { kind: 'accepted', epoch, now }, { kind: 'refused', epoch, now },
        { kind: 'closed', epoch, now }, { kind: 'drained', epoch, bytes, now }, { kind: 'drained', epoch, bytes, now }, { kind: 'source-bytes', bytes, now },
        { kind: 'source-bytes', bytes, now }, { kind: 'tick', now }, { kind: 'credentials-rotated', version, now },
      ];
      const e = events[dice(events.length)] ?? { kind: 'tick', now };
      all.push({ s, e, c });
      s = stepRelay(s, e, c).state;
    }
  }
  return all;
}
const questions = (all: readonly Asked[]): number[] => all.flatMap(({ s, e, c }) => relayQuestion(s, e, c));

test('it answers as the guard of the store does, whatever happens and however large the numbers', () => {
  const kinds = new Set<string>();
  for (const { s, e, c } of walk(12_000, 7)) {
    const want = stepRelay(s, e, c), said = stepProvedRelay(s, e, c);
    assert.deepEqual(said, { ...want, flowing: isFlowing(want.state, e.now, c) });
    kinds.add(said.action.kind === 'destroy' ? said.action.reason : said.action.kind);
  }
  assert.deepEqual([...kinds].toSorted(), ['discard', 'hold', 'none', 'open', 'overflow', 'refused', 'stale', 'stalled', 'write']);
});

/** sha256 of what the file for every machine answers to `walk(steps, start)`; where the proved program runs, it says the same. */
export function asProved(steps: number, start: number): string {
  const all = questions(walk(steps, start)), file = askRelayCore(all);
  assert.equal(file.length, steps * 59);
  if (PROGRAM !== null) assert.deepEqual(by(PROGRAM, all), Buffer.from(file));
  return sha(file);
}
test('the file for every machine answers as the proved program does', () => {
  assert.equal(asProved(6000, 1), PROVED);
});

/** All that can happen to a relay where 3 bytes may wait, 3 ms long, and 2 refusals hold it: each event at once, after 1 ms and after 3. */
function happens(s: RelayState, now: number): RelayEvent[] {
  return [0, 1, 3].map((passed) => now + passed).flatMap((at) => [
    { kind: 'dial', now: at }, { kind: 'tick', now: at }, ...[0, 1, 2, 4].map((bytes) => ({ kind: 'source-bytes', bytes, now: at } as const)),
    ...[s.epoch - 1, s.epoch, s.epoch + 1].flatMap((epoch) => [
      ...(['accepted', 'refused', 'closed'] as const).map((kind) => ({ kind, epoch, now: at })),
      ...[0, 1, 9].map((bytes) => ({ kind: 'drained', epoch, bytes, now: at } as const)),
    ]),
    { kind: 'credentials-rotated', version: s.credentials, now: at }, { kind: 'credentials-rotated', version: s.credentials + 1, now: at },
  ] satisfies RelayEvent[]);
}
const wordOf = (a: RelayAction): number =>
  a.kind === 'destroy' ? 5 + ['overflow', 'stalled', 'refused', 'stale'].indexOf(a.reason) : ['none', 'hold', 'open', 'write', 'discard'].indexOf(a.kind);

test('states.bin is all that can happen to a small relay: 134 states, 78 events each, and the guard of the store fills it with the same bytes', () => {
  const c = relayConfig({ maxBufferedBytes: 3, maxStallMs: 3, refusalLimit: 2 });
  const key = (s: RelayState, now: number): string => JSON.stringify([
    s.verdict, s.bufferedBytes, s.refusedCount, s.held, s.dialedWith === s.credentials, s.delivered,
    s.live ? Math.min(3, now - s.lastDrainAt) : 0, s.delivered ? Math.min(3, now - s.deliveredAt) : 0,
  ]);
  const start = startRelay({ epoch: 5, refusedCount: 0, held: false, credentials: 5 });
  const found = [{ s: start, now: 16 }], place = new Map([[key(start, 16), 0]]), table: number[] = [];
  for (const { s, now } of found) {
    for (const e of happens(s, now)) {
      const { state, action } = stepRelay(s, e, c), k = key(state, e.now), at = place.get(k) ?? place.size;
      if (at === place.size) {
        place.set(k, at);
        found.push({ s: state, now: e.now });
      }
      table.push(at, wordOf(action) + (isFlowing(state, e.now, c) ? 16 : 0));
    }
  }
  assert.deepEqual([found.length, table.length], [134, 134 * 78 * 2]);
  const kept = readFileSync(join(CORE, 'states.bin'));
  assert.equal(Buffer.compare(Buffer.from(table), kept), 0, 'states.bin is not what the guard of the store does');
  const all = Array.from({ length: 134 * 78 }, (_, k) => [2, Math.floor(k / 78), k % 78]).flat();
  for (const said of [askRelayCore(all), ...(PROGRAM === null ? [] : [by(PROGRAM, all)])]) assert.equal(Buffer.compare(said, kept), 0);
});

test('the source, the program, the file and the table that are kept belong together', () => {
  const rows = readFileSync(join(CORE, 'tables.sha256'), 'utf8').trim().split('\n').map((l) => l.split('  '));
  assert.deepEqual(rows.map(([, file]) => file), ['src/main.rt', 'egress-relay-linux-x64', 'tables.txt', 'states.bin']);
  for (const [sum, file = ''] of rows) assert.equal(sha(readFileSync(join(CORE, file))), sum, file);
});

test('what is no question gets no answer: a limit of 0, half a byte, a socket that is and is not there', () => {
  const s = startRelay(), c = { maxBufferedBytes: 3, maxStallMs: 3, refusalLimit: 2 }, tick = { kind: 'tick', now: 1 } as const;
  for (const none of ['maxBufferedBytes', 'maxStallMs', 'refusalLimit']) {
    const asked = relayQuestion(s, tick, { ...c, [none]: 0 });
    assert.throws(() => stepProvedRelay(s, tick, { ...c, [none]: 0 }), InvariantError);
    if (PROGRAM !== null) assert.deepEqual([...by(PROGRAM, asked)], [255]);
  }
  for (const now of [-1, 1.5, Number.NaN, 2 ** 53]) assert.throws(() => stepProvedRelay(s, { kind: 'tick', now }, c), /not a whole number/);
  assert.throws(() => stepProvedRelay({ ...s, live: true }, tick, c), /only then/);
  for (const [asked, want] of [[[7], [255]], [[0, 1], [255]], [[2, 134, 0], [255, 255]], [[2, 0, 78, 2, 0, 0], [255, 255, 1, 2]], [[2, 0], [255]]] as const) {
    assert.deepEqual([...askRelayCore(asked)], [...want]);
    if (PROGRAM !== null) assert.deepEqual([...by(PROGRAM, [...asked])], [...want]);
  }
});
