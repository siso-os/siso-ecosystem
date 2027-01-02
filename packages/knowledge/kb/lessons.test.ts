// Lessons: what our own projects paid for answers a plain question, with a link to the fix, and stays silent when it only comes close.
// Every lesson here is invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { askSure, formatAnswer, loadShelf } from './ask.ts';
import { listen, loadFeeds } from './feeds.ts';
import { lessonsFor, loadLessons } from './lessons.ts';
import { isObj, objs, parseJsonText, type Json } from './parse.ts';

process.env['SISO_ASKED'] = ''; // a test's question is nobody's question
const ROOT = resolve(import.meta.dirname, '../../..');
const LINK = 'https://example.org/commit/abc';
const lesson = (title: string, asks: unknown, more: Json = {}): Json => ({
  kind: 'lesson', title, says: 'The second save read the old row.', who: ['A fix in the walrus shop'], url: LINK, date: '2026-01-02', words: '', asks, ...more,
});
const WALRUS = lesson('Reserve the walrus in the same write as the order', [
  'two visitors adopted the last walrus', 'how do I stop one walrus going to two homes', 'the walrus was sold twice',
]);
const OTHERS = [
  lesson('Feed the pelican before the tour', ['why does the pelican bite visitors', 'when do I feed a pelican']),
  lesson('Close the aquarium valve by hand', ['the aquarium floods at night', 'how do I close a stuck valve']),
  lesson('Paint the shed in spring', ['the paint on the shed peels', 'when should I paint a shed']),
];

function folder(t: TestContext, rows: readonly Json[], name = 'lessons.jsonl'): string {
  const dir = mkdtempSync(join(tmpdir(), 'ask-lessons-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, name), rows.map((r) => JSON.stringify(r)).join('\n'));
  return dir;
}
const found = (dir: string, question: string, also: readonly string[] = [], limit = 2): string[] =>
  lessonsFor(loadLessons(dir), [question, ...also], limit).map((l) => l.title.split(' ').slice(0, 3).join(' '));

describe('our own lessons in siso ask', () => {
  it('answers a question put in other words than the lesson, and gives the fix that paid for it', (t) => {
    const dir = folder(t, [WALRUS, ...OTHERS]);
    assert.deepEqual(found(dir, 'the last walrus was adopted by two visitors'), ['Reserve the walrus']);
    const [one] = lessonsFor(loadLessons(dir), ['the last walrus was adopted by two visitors']);
    assert.deepEqual(one, {
      title: 'Reserve the walrus in the same write as the order', says: 'The second save read the old row.', from: 'A fix in the walrus shop',
      date: '2026-01-02', url: LINK,
    });
  });

  it('is silent when it only comes close', (t) => {
    const dir = folder(t, [WALRUS, ...OTHERS]);
    assert.deepEqual(found(dir, 'walrus'), [], 'one word is a coincidence');
    assert.deepEqual(found(dir, 'walrus sold'), ['Reserve the walrus'], 'two are not');
    assert.deepEqual(found(dir, 'the walrus was sold twice by zeppelin'), [], 'nobody here ever heard of the rarest word');
    assert.deepEqual(found(dir, 'walrus insurance for visitors on a tour bus in winter'), [], 'most of the question is about something else');
    assert.deepEqual(found(dir, 'the pelican paint and the walrus valve'), [], 'no single question of any lesson is this one');
    assert.deepEqual(found(dir, 'how do we'), [], 'a question with no topic');
    assert.deepEqual(found(dir, 'the order write'), [], 'words of the lesson, but none of the questions it answers');
  });

  it('puts the closest lesson first, each once, and no more than asked for', (t) => {
    const near = lesson('Count every walrus', ['two visitors saw the last walrus and it was adopted by nobody']);
    const dir = folder(t, [near, WALRUS, ...OTHERS]);
    const question = 'two visitors adopted the last walrus';
    assert.deepEqual(found(dir, question, [question]), ['Reserve the walrus', 'Count every walrus']);
    assert.deepEqual(found(dir, question, [], 1), ['Reserve the walrus']);
    assert.deepEqual(found(dir, 'nobody here knows zeppelins', [question], 1), ['Reserve the walrus'], 'found through the expert words');
  });

  it('reads every row that has questions, a name for itself and a link', (t) => {
    const dir = folder(t, [
      lesson('no questions', []), lesson('not a list', 'two visitors'), lesson(' ', ['a b']), lesson('no link', ['a b'], { url: 'file:///x' }),
      lesson('long', ['why is it long', null, ''], { says: 'x'.repeat(400), who: 'nobody', date: null }),
    ]);
    const rows = loadLessons(dir);
    assert.deepEqual(rows.map((r) => [r.lesson.title, r.asks.length, r.lesson.says.length, r.lesson.from, r.lesson.date]), [['long', 1, 320, '', '']]);
    assert.deepEqual(loadLessons(folder(t, [WALRUS], 'lessons.txt')), []);
    assert.deepEqual(loadLessons(join(dir, 'missing')), []);
  });

  it('says so in plain words, counts as knowing, and is not also told as hearsay', (t) => {
    const shelf = loadShelf(ROOT, null, folder(t, [WALRUS, ...OTHERS])), r = askSure(shelf, 'two visitors adopted the last walrus');
    assert.equal(r.known, true);
    assert.deepEqual(r.heard, []);
    const text = formatAnswer(r);
    assert.match(text, /^We have paid for something like this before:\n- Reserve the walrus in the same write as the order\n {2}The second save read/);
    assert.match(text, /\n {2}A fix in the walrus shop, 2026-01-02: https:\/\/example\.org\/commit\/abc\n/);
    assert.doesNotMatch(text, /We do not know yet/);
    const no = askSure(shelf, 'which zeppelin should a walrus rent');
    assert.deepEqual([no.known, no.lessons.length], [false, 0]);
    assert.match(formatAnswer(no), /^We do not know yet/);
  });

  it('tells a lesson once, also when its own title is what was asked', (t) => {
    const dir = folder(t, [lesson('Reserve the walrus order', ['reserve a walrus order']), ...OTHERS]), question = 'reserve the walrus order';
    assert.deepEqual(listen(loadFeeds(dir), [question], 3).map((v) => v.title), ['Reserve the walrus order']);
    const r = loadShelf(ROOT, null, dir).ask(question);
    assert.deepEqual([r.lessons.length, r.heard], [1, []]);
  });

  it('reaches a script too, as `lessons` beside `known`', (t) => {
    const dir = folder(t, [WALRUS, ...OTHERS]);
    const run = (question: string) => {
      const args = ['bin/siso-kb.ts', 'ask', '--json', '--repo', ROOT, '--feeds', dir, question];
      const body = parseJsonText(spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' }).stdout);
      return isObj(body) ? [body['known'], objs(body['lessons']).map((l) => l['url'])] : [];
    };
    assert.deepEqual(run('two visitors adopted the last walrus'), [true, [LINK]]);
    assert.deepEqual(run('which zeppelin should a walrus rent'), [false, []]);
  });
});
