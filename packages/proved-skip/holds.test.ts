// SPDX-License-Identifier: MIT
// Catches: plain code that says skip where the proved core says run. The answers are the proved program's own (bin/race-holds.ts printed them).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answersOf, questions } from './fixtures/questions.ts';
import { holds } from './holds.core.ts';

const PROVED = '004301a90800a1a020802acc032840042a00104017140234421004024120c809e4184410bc0489059b4a92440460248120832cb03228d03072630cca15072029';

test('the plain code answers 512 questions as the proved program did', () => {
  assert.equal(answersOf(questions(512).map(([kept, now]) => holds(kept, now))), PROVED);
});
