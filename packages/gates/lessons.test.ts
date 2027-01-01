// Proves the lessons: each one that ships sees its planted mistakes and leaves its correct code alone, and one without a proof is refused.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { findLesson, parseLesson, readLessons } from './lessons.ts';
import { knownMistakes, PROVEN } from './mistakes.ts';

const TORN = {
  patterns: ['setTimeout($JOB, Infinity)'], needs: [], message: 'Infinity is read as no wait at all', fix: 'Leave the timer out.',
  bad: ['setTimeout(stop, Infinity);', 'const t = setTimeout(() => { stop(a, b); }, Infinity)'],
  good: ['setTimeout(stop, 5_000);', 'setTimeout(stop, Math.min(wait, MOST));'],
};
const why = (over: Record<string, unknown>, id = 'timer-without-end'): string => {
  const r = parseLesson(id, { ...TORN, ...over });
  return r.ok ? '' : r.error;
};
const hits = (pattern: string, code: string, unless: readonly string[] = []): string[] =>
  findLesson({ ...TORN, patterns: [pattern], unless }, code).map((h) => code.slice(h.from, h.to + 1));

test('every lesson that ships is found by the shared check in code that has it, and not in its correct code', () => {
  const all = readLessons();
  assert.ok(all.length > 0);
  for (const { id, bad, good } of all) {
    const found = (code: string): boolean => knownMistakes('src/a.ts', code).some((m) => m.rule === `lesson/${id}`);
    assert.deepEqual([bad.map(found), good.map(found)], [bad.map(() => true), good.map(() => false)], id);
    assert.equal(PROVEN[`lesson/${id}`], undefined, 'a lesson warns: it refuses nobody\'s change');
  }
});

test('a hole is one expression or any amount of code, with its brackets closed', () => {
  assert.deepEqual(hits('send($A, 0)', 'send(pick(a, b), 0); send(a, b, 0); send(0)'), ['send(pick(a, b), 0)']);
  assert.deepEqual(hits('on($$$, "end")', "on('end'); on(a, { b: [1, 2] }, 'end')"), ["on(a, { b: [1, 2] }, 'end')"]);
  assert.deepEqual(hits('lock($A) unlock', 'lock(a)\nconst b = 1\nunlock'), [], 'one expression does not run on into the next statement');
  assert.deepEqual(hits('f([$A], 1)', 'f([a,], 1,)'), ['f([a,], 1,)'], 'a last comma makes no difference');
});

test('words in comments and strings are no code, and a method or a function of the same name is another one', () => {
  assert.deepEqual(hits('send($A, 0)', "// send(a, 0)\nconst s = 'send(a, 0)'; box.send(a, 0); function send(a, 0) {}"), []);
  assert.deepEqual(hits('say("a b")', "say('a b'); say('a c')"), ["say('a b')"]);
  assert.deepEqual(hits('send($A, 0)', 'send(safe(a), 0); send(b, 0)', ['safe']), ['send(b, 0)']);
  assert.deepEqual(findLesson({ ...TORN, patterns: ['send($A, 0)'], needs: ['now'], unless: [] }, 'send(a, 0); send(at(now()), 0)').length, 1);
});

test('a lesson without its proof is refused, and says what to mend', () => {
  assert.equal(why({}), '');
  assert.match(why({}, 'timer'), /two or more words/);
  assert.match(why({ bad: ['setTimeout(stop, Infinity)', 'setTimeout(stop, 9)'] }), /does not see its own mistake: bad example 2/);
  assert.match(why({ good: [TORN.good[0], 'setTimeout(f, Infinity)'] }), /blames correct code: good example 2/);
  assert.match(why({ good: ['a()', 'b()'] }), /no good example is like the mistake/);
  assert.match(why({ bad: TORN.bad.slice(1) }), /two examples each/);
  assert.match(why({ unless: ['safe'] }), /no good example needs the exception/);
  assert.match(why({ needs: ['stop'] }), /no good example shows why/);
  assert.match(why({ patterns: [...TORN.patterns, 'setInterval($A, Infinity)'] }), /no bad example needs the pattern/);
  assert.match(why({ fix: 'one\ntwo' }), /one line each/);
  assert.match(why({ client: 'x' }), /client is no field/);
});

test('a pattern that would be found everywhere, or that says nothing exact, is refused', () => {
  const no = (pattern: string): string => why({ patterns: [pattern] });
  assert.match(no('$A($B)'), /must start with a word/);
  assert.match(no('call($A'), /names too little/);
  assert.match(no('call($A); $$$'), /must not end/);
  assert.match(no('swap($A, $A)'), /same name twice/);
  assert.match(no('call($lower, 1)'), /in capitals/);
});

test('a long file and a greedy pattern end in time', () => {
  const code = `start(${'f(a, [b]); '.repeat(4_000)}`, from = performance.now();
  assert.deepEqual(hits('f($$$ [$$$ g $$$ h $$$ k)', code), []);
  assert.ok(performance.now() - from < 20_000);
});

test('a lesson on disk that cannot be read stops the check', (t) => {
  const dir = join(makeTmp(t), 'lessons');
  mkdirSync(dir);
  assert.deepEqual(readLessons(dir), []);
  writeFileSync(join(dir, 'timer-without-end.json'), JSON.stringify({ ...TORN, bad: [] }));
  assert.throws(() => readLessons(dir), /timer-without-end\.json: bad and good need two/);
  assert.throws(() => readLessons(join(dir, 'gone')), /ENOENT/);
});
