// SPDX-License-Identifier: MIT
// Catches: a landing line that is not the proved one. landing-core/ holds the rule in Rattle: what lands has a green check of that very commit on
// main's files as they are now, one at a time and with the lock; a red or dead change never makes the next one red; who waits, waits for one that
// moves; first checks go before guesses, and never more run than there is room. landing.wasm is the same source, without its promises, for every
// machine: here it answers as the proved program does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { askLandingCore } from '../ci/landing-line.ts';

/** sha256 of the proved program's answers to `questions(4000, 1)`. Where it runs (Linux x64) it is asked again. */
const PROVED = '67d0f7aeefdbc21445b3fdf48fa262e9299fd886805e2bd6f89c6810f1c78d39';
const KEPT = process.platform === 'linux' && process.arch === 'x64' ? join(import.meta.dirname, 'landing-core', 'landing-linux-x64') : null;
/** prove-core.sh puts programs with a planted mistake here: this file must then be red. */
const PROGRAM = process.env['PROGRAM'] ?? KEPT;

/** Lines of up to six changes with up to twelve checks, few commits and few files, so that they often meet. */
function questions(many: number, start: number): Uint8Array {
  let seed = start;
  const next = (n: number): number => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
  const rare = (): number => next(4) === 0 ? 1 : 0, file = (): number[] => [next(4), next(40) === 0 ? 1 : 0];
  return Uint8Array.from(Array.from({ length: many }, () => {
    const n = next(7), m = next(13), first = next(7);
    return [
      ...file(), rare(), 1 - rare() + 2 * rare(), next(5), rare(), ...file(), n, 0, m, 0,
      ...Array.from({ length: n }, (_, i) => [(first + i) % 7, 0, rare(), next(4)]).flat(),
      ...Array.from({ length: m }, () => [next(7), 0, next(2), ...file(), ...file(), 1 + (next(3) === 0 ? next(4) : 3)]).flat(),
    ];
  }).flat());
}
const digest = (said: Uint8Array): string => createHash('sha256').update(said).digest('hex');
function proved(program: string, asked: Uint8Array): Uint8Array {
  const { status, stdout } = spawnSync(program, { input: asked, maxBuffer: 1 << 26, timeout: 20_000 });
  assert.equal(status, 0);
  return new Uint8Array(stdout);
}

test('the landing line that every machine runs answers as the proved program', () => {
  const asked = questions(4000, 1), ours = askLandingCore(asked);
  if (PROGRAM !== null) {
    assert.equal(digest(proved(PROGRAM, asked)), digest(ours));
    const more = questions(30_000, 20261225);
    assert.equal(digest(proved(PROGRAM, more)), digest(askLandingCore(more)));
  }
  assert.equal(digest(ours), PROVED);
});
