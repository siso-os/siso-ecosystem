// SPDX-License-Identifier: MIT
// Catches: a message, a payment or a post that is sent twice on a guess, and a full page that is opened because the site said slow down, sign in
// or prove who you are. external-write-core/ holds the rule in Rattle, proved; external-write.wasm is the same source for every machine. Here both
// answer as the store's own guard does. What was sent is a debt in there that no code can forget: refused.txt has the ways to try, and where the
// compiler is (prove-core.sh brings it) each of them must fail to compile, for its own reason.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  classifyOutcome, EXTERNAL_OUTCOMES, startLane, startWrite, stepWrite, writeConfig,
  type Lane, type WriteConfig, type WriteEvent, type WriteState,
} from '../store/resilience/index.ts';
import { InvariantError } from './assert.ts';
import { askWriteCore, classifyProved, stepProvedWrite, writeQuestion } from './external-write-rattle.ts';

/** sha256 of the proved program's answers to `walk(6000, 1)` and to every status. Where it runs (Linux x64) it is asked again. */
const PROVED = 'f7351abf6fd34e19770e72d4a860b5bbaf555cce202260209b88f471cadd6946';
const CORE = join(import.meta.dirname, '../formal/external-write-core');
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(CORE, 'external-write-linux-x64') : null;
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT;
const by = (program: string, input: readonly number[]): Uint8Array => spawnSync(program, { input: Uint8Array.from(input), maxBuffer: 1 << 26 }).stdout;

interface Asked { readonly w: WriteState; readonly l: Lane; readonly e: WriteEvent; readonly c: WriteConfig }
/** Walks by the store's guard: small numbers, where every limit is met often, or some near the largest that a number can be. */
function walk(steps: number, start: number): Asked[] {
  let seed = start;
  const dice = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
  const all: Asked[] = [];
  while (all.length < steps) {
    const far = dice(4) === 0, c = writeConfig({
      burst: far ? 2 ** 20 - 1 : 1 + dice(4), perMs: far ? 2 ** 33 : 1 + dice(6), cooldownMs: dice(5), settleMs: dice(3), maxAttempts: 1 + dice(5),
    });
    let now = far ? 2 ** 50 : 0, w = startWrite(dice(3) === 0 ? 'idempotent' : 'one-shot'), l = startLane(now, c);
    for (let k = 0; k < 40; k += 1) {
      now = Math.max(0, now + dice(6) * (far ? 2 ** 31 + 1 : 1) - (dice(6) === 0 ? 2 : 0));
      const outcome = EXTERNAL_OUTCOMES[dice(7)] ?? 'ok', attempt = w.attempts + (dice(5) === 0 ? 1 : 0) - (w.attempts > 0 && dice(5) === 0 ? 1 : 0);
      const found = (['applied', 'absent', 'absent', 'unknown'] as const)[dice(4)] ?? 'unknown';
      const said: WriteEvent = { kind: 'outcome', attempt, outcome, now, ...(dice(2) === 0 ? { retryAfterMs: dice(9) } : {}) };
      const events: readonly WriteEvent[] = [
        { kind: 'go', now }, { kind: 'go', now }, said, said, { kind: 'read-back', found, now }, { kind: 'cleared', now }, { kind: 'restarted', now },
      ];
      const e = events[dice(events.length)] ?? said;
      all.push({ w, l, e, c });
      ({ write: w, lane: l } = stepWrite(w, l, e, c));
      if ((w.phase === 'done' || w.phase === 'failed') && dice(4) === 0) w = startWrite(w.policy);
    }
  }
  return all;
}
const EVIDENCE = [null, ...Array.from({ length: 999 }, (_, k) => k + 1)].flatMap((status) => Array.from({ length: 8 }, (_, f) => (
  { status, challenged: f % 2 === 1, signedOut: f % 4 >= 2, shapeOk: f >= 4 })));

test('it answers as the guard of the store does, whatever happens and however large the numbers', () => {
  const seen = new Set<string>();
  for (const { w, l, e, c } of walk(12_000, 7)) {
    const said = stepProvedWrite(w, l, e, c);
    assert.deepEqual(said, stepWrite(w, l, e, c));
    seen.add(said.action.kind).add(said.write.phase).add(said.write.route);
  }
  assert.deepEqual([...seen].toSorted(), [
    'blocked', 'done', 'failed', 'in-flight', 'light', 'needs-human', 'none', 'page', 'read-back', 'ready', 'send', 'verify', 'wait',
  ]);
});

test('every HTTP answer is taken for what the guard of the store takes it for', () => {
  for (const h of EVIDENCE) assert.equal(classifyProved(h), classifyOutcome(h), JSON.stringify(h));
});

/** sha256 of what the file for every machine answers to `walk(steps, start)` and to every status; where the proved program runs, it says the same. */
export function asProved(steps: number, start: number): string {
  const all = [
    ...walk(steps, start).flatMap(({ w, l, e, c }) => writeQuestion(w, l, e, c)),
    ...EVIDENCE.flatMap((h, k) => [1, (h.status ?? 0) % 256, Math.floor((h.status ?? 0) / 256), k % 8]),
  ], file = askWriteCore(all);
  assert.equal(file.length, steps * 45 + EVIDENCE.length);
  if (PROGRAM !== null) assert.deepEqual(by(PROGRAM, all), Buffer.from(file));
  return createHash('sha256').update(file).digest('hex');
}
test('the file for every machine answers as the proved program does', () => {
  assert.equal(asProved(6000, 1), PROVED);
});

test('what is no question gets no answer', () => {
  const w = startWrite('one-shot'), c = { burst: 2, perMs: 4, cooldownMs: 3, settleMs: 1, maxAttempts: 3 };
  const l = startLane(0, c), go = { kind: 'go', now: 0 } as const;
  for (const none of [{ burst: 0 }, { perMs: 0 }, { maxAttempts: 0 }, { burst: 2 ** 27, perMs: 2 ** 26 }]) {
    assert.throws(() => stepProvedWrite(w, l, go, { ...c, ...none }), InvariantError);
    if (PROGRAM !== null) assert.deepEqual([...by(PROGRAM, writeQuestion(w, l, go, { ...c, ...none }))], [255]);
  }
  for (const now of [-1, 1.5, Number.NaN, 2 ** 53]) assert.throws(() => stepProvedWrite(w, l, { kind: 'go', now }, c), /not a whole number/);
  for (const status of [-1, 0, 1.5, 65_536]) {
    assert.throws(() => classifyProved({ status, challenged: false, signedOut: false, shapeOk: true }), /no HTTP status/);
  }
  for (const asked of [[7], [0, 1], [1, 200, 0]]) {
    for (const said of [askWriteCore(asked), ...(PROGRAM === null ? [] : [by(PROGRAM, asked)])]) assert.deepEqual([...said], [255]);
  }
});

test('what was sent cannot be forgotten: each way to try it is no program', { timeout: 300_000 }, (t) => {
  const source = readFileSync(join(CORE, 'src/main.rt'), 'utf8');
  const ways = readFileSync(join(CORE, 'refused.txt'), 'utf8').trim().split('\n').map((row) => row.split('~').map((x) => x.replaceAll('\\n', '\n')));
  const compiler = PROGRAM === KEPT && spawnSync('cargo-rattle', ['--version']).status === 0;
  const dir = makeTmp(t, 'owed'), home = join(dir, 'external_write');
  if (compiler) {
    assert.equal(spawnSync('cargo-rattle', ['new', 'external_write'], { cwd: dir }).status, 0);
    for (const part of ['src', 'specs', 'proofs']) cpSync(join(CORE, part), join(home, part), { recursive: true });
    assert.equal(spawnSync('cargo-rattle', ['build'], { cwd: home }).status, 0, 'as it stands, it compiles');
  }
  assert.equal(ways.length, 6);
  for (const [name = '', from = '', to = '', why = ''] of ways) {
    assert.equal(source.split(from).length, 2, `${name}: its text is not in the source once`);
    assert.ok(why.length > 10, `${name}: no reason`);
    if (!compiler) continue;
    writeFileSync(join(home, 'src/main.rt'), source.replace(from, () => to));
    const { status, stderr } = spawnSync('cargo-rattle', ['build'], { cwd: home, encoding: 'utf8' });
    assert.notEqual(status, 0, `${name}: it compiles`);
    assert.ok(stderr.includes(why), `${name}: refused, but for another reason:\n${stderr}`);
  }
});
