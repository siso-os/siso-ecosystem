// Proves the lessons: each one that ships sees its planted mistakes and leaves its correct code alone, and one without a proof is refused.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import {
  checkGraduationReady, findLesson, MIN_GRADUATION_FILES, parseGraduation, parseLesson, readLessons,
} from './lessons.ts';
import { enforcementOf, knownMistakes } from './mistakes.ts';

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

test('every lesson that ships is found by the shared check, fails if removed, and enforces warn vs graduated block', () => {
  const all = readLessons();
  assert.ok(all.length >= 53, `expected promoted lesson batch 3 (>= 53), got ${all.length}`);
  const blocking = all.filter((l) => l.enforcement === 'block');
  assert.ok(blocking.length >= 52, `expected at least 52 graduated blocking lessons, got ${blocking.length}`);
  for (const lesson of all) {
    const { id, bad, good, enforcement, graduation } = lesson;
    const found = (code: string): boolean => knownMistakes('src/a.ts', code).some((m) => m.rule === `lesson/${id}`);
    assert.deepEqual([bad.map(found), good.map(found)], [bad.map(() => true), good.map(() => false)], id);
    // Planted-fault removal check: removing this lesson must leave its planted bad examples uncaught by any other lesson.
    const others = all.filter((o) => o.id !== id);
    for (const sample of bad) {
      const caughtWithoutSelf = others.some((o) => findLesson(o, sample).length > 0);
      assert.equal(caughtWithoutSelf, false, `${id}: planted fault must fail detection when ${id} is removed`);
    }
    if (enforcement === 'block') {
      assert.ok(graduation !== undefined, `${id}: block lesson must carry graduation evidence`);
      assert.equal(checkGraduationReady(graduation), null, id);
      assert.equal(enforcementOf(`lesson/${id}`, all), 'stop', `${id}: graduated lesson must escalate to stop`);
    } else {
      assert.equal(enforcementOf(`lesson/${id}`, all), 'warn', `${id}: ungraduated lesson must stay warn`);
    }
  }
  assert.equal(enforcementOf('lesson/paging-without-end', all), 'warn');
  assert.equal(enforcementOf('lesson/async-foreach-dropped', all), 'stop');
  assert.equal(enforcementOf('lesson/unvalidated-redirect-from-request', all), 'stop');
  assert.equal(enforcementOf('lesson/target-blank-without-noopener', all), 'stop');
  assert.equal(enforcementOf('lesson/tls-verification-disabled', all), 'stop');
  assert.equal(enforcementOf('lesson/shell-exec-template-interpolation', all), 'stop');
  assert.equal(enforcementOf('lesson/sql-request-template-interpolation', all), 'stop');
});

test('JSX-mode lessons catch planted faults and allow safe code in .tsx files', () => {
  const hasRule = (file: string, code: string, id: string): boolean =>
    knownMistakes(file, code).some((m) => m.rule === `lesson/${id}`);
  const badLink = 'export const A = ({ u }: { u: string }) => <a href={u} target="_blank">Go</a>;';
  const goodLink = 'export const A = ({ u }: { u: string }) => <a href={u} target="_blank" rel="noopener noreferrer">Go</a>;';
  const badCard = 'export const C = ({ bio }: { bio: string }) => <div dangerouslySetInnerHTML={{ __html: `<p>${bio}</p>` }} />;';
  const goodCard = 'export const C = ({ bio }: { bio: string }) => <div dangerouslySetInnerHTML={{ __html: `${DOMPurify.sanitize(bio)}` }} />;';
  assert.equal(hasRule('src/Link.tsx', badLink, 'target-blank-without-noopener'), true);
  assert.equal(hasRule('src/Link.tsx', goodLink, 'target-blank-without-noopener'), false);
  assert.equal(hasRule('src/Card.tsx', badCard, 'unsafe-innerhtml-interpolation'), true);
  assert.equal(hasRule('src/Card.tsx', goodCard, 'unsafe-innerhtml-interpolation'), false);
});

test('batch 3 graduated blocking lessons enforce stop and fail planted-fault detection when removed', () => {
  const all = readLessons();
  const byId = new Map(all.map((lesson) => [lesson.id, lesson]));
  const batch3Ids = [
    'catch-returns-http-200',
    'console-log-auth-credential',
    'cors-wildcard-header-with-credentials',
    'document-write-dynamic-sink',
    'express-trust-proxy-boolean-true',
    'git-force-push-unchecked',
    'hardcoded-jwt-signing-secret',
    'http-response-password-field-leak',
    'jwt-verify-ignore-expiration',
    'localstorage-stores-auth-secret',
    'nosql-operator-injection-req',
    'postmessage-wildcard-target-origin',
    'prototype-pollution-mutation',
    'request-direct-fs-access',
    'request-path-traversal-join',
    'ssrf-unvalidated-request-fetch',
    'static-zero-cipher-iv',
    'truncating-currency-to-cents',
    'unfiltered-bulk-delete-update',
    'unsafe-html-insert-adjacent',
    'user-controlled-regex-redos',
    'weak-rsa-key-size',
    'weak-symmetric-cipher',
    'window-message-unchecked-origin',
    'world-writable-file-mode',
  ] as const;
  for (const id of batch3Ids) {
    const lesson = byId.get(id);
    assert.ok(lesson !== undefined, `missing batch 3 lesson ${id}`);
    assert.equal(lesson.enforcement, 'block', `${id}: expected block enforcement`);
    assert.ok(lesson.graduation !== undefined, `${id}: expected graduation proof`);
    assert.equal(lesson.graduation.falsePositives, 0, `${id}: expected 0 false positives`);
    assert.ok(lesson.graduation.filesScanned >= 1200, `${id}: expected >= 1200 files scanned`);
    assert.equal(enforcementOf(`lesson/${id}`, all), 'stop', `${id}: expected stop enforcement`);
    const others = all.filter((other) => other.id !== id);
    for (const sample of lesson.bad) {
      assert.equal(knownMistakes('src/a.ts', sample).some((m) => m.rule === `lesson/${id}`), true, `${id}: must catch planted fault`);
      assert.equal(others.some((other) => findLesson(other, sample).length > 0), false, `${id}: planted fault must fail if removed`);
    }
    for (const safe of lesson.good) {
      assert.equal(knownMistakes('src/a.ts', safe).some((m) => m.rule === `lesson/${id}`), false, `${id}: must allow safe code`);
    }
  }
});

test('graduation to block fails closed without zero-FP corpus evidence', () => {
  const validGrad = {
    verifiedAt: '2027-01-01', filesScanned: MIN_GRADUATION_FILES, reposScanned: 1, falsePositives: 0, truePositives: 0,
  };
  assert.equal(why({ enforcement: 'warn' }), '');
  assert.equal(why({ enforcement: 'block', graduation: validGrad }), '');
  assert.match(why({ enforcement: 'strict' }), /must be `warn` or `block`/);
  assert.match(why({ enforcement: 'block' }), /requires graduation proof/);
  assert.match(why({ enforcement: 'block', graduation: { ...validGrad, falsePositives: 1 } }), /false positive/);
  assert.match(why({ enforcement: 'block', graduation: { ...validGrad, filesScanned: 100 } }), /minimum 500/);
  assert.match(why({ enforcement: 'block', graduation: { ...validGrad, reposScanned: 0 } }), /at least 1 repository/);
  assert.match(why({ enforcement: 'block', graduation: { ...validGrad, verifiedAt: '2027-02-30' } }), /calendar date/);
  assert.equal(parseGraduation({ ...validGrad, extra: 1 }).ok, false);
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
