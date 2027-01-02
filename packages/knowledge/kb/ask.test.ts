// ask over the real corpus: the right record comes near the top, an uncovered question gets "we do not know yet", and
// every corpus file is searchable whether or not the index has caught up with it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { main } from '../../../bin/siso-kb.ts';
import { answerLines, askSure, formatAnswer, loadShelf, type Shelf } from './ask.ts';
import { loadMap, place, type Problem } from './map.ts';
import { objs, parseJsonText, readJson, str, type Json } from './parse.ts';
import { spoken, stem, words } from './words.ts';

process.env['SISO_ASKED'] = ''; // a test's question is nobody's question
process.env['SISO_ASK_FEEDS'] = join(tmpdir(), 'siso-ask-no-feeds'); // nor does it read what this machine has collected
const ROOT = resolve(import.meta.dirname, '../../..');
const SHELF = loadShelf(ROOT, join(ROOT, 'corpus'));
const SET = readJson(join(import.meta.dirname, 'fixtures/ask-questions.json')) as Json;
const answerable = objs(SET['answerable']), unanswerable = objs(SET['unanswerable']);

/** Rank of the first accepted record, from 1; 0 when none came back. A bare `#id` must match the whole id. */
function rank(row: Json, also: readonly string[]): number {
  const accept = (Array.isArray(row['accept']) ? row['accept'] : []).map((a) => str(a).toLowerCase())
    .map((a) => (a.startsWith('#') && !a.includes(' ') ? `${a} ` : a));
  return 1 + SHELF.ask(str(row['q']), 5, also).answers.findIndex(({ record: r }) => accept.some((a) => `${r.ref} ${r.title} `.toLowerCase().includes(a)));
}
const inTopThree = (also: (row: Json) => string[]): number => answerable.map((q) => rank(q, also(q))).filter((n) => n >= 1 && n <= 3).length;

/** Everything a small repo needs to be asked. */
function folder(t: TestContext, corpus: Json, files: Readonly<Record<string, string>> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ask-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const sub of ['corpus/strata', 'docs/adr', 'GOALS/map']) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, 'corpus/corpus-index.json'), JSON.stringify({ entries: [] }));
  writeFileSync(join(dir, 'corpus/strata/new.json'), JSON.stringify(corpus));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
/** A shelf of made-up records, so a test can say exactly what comes back. */
function small(t: TestContext, corpus: Json, files: Readonly<Record<string, string>> = {}): Shelf {
  const dir = folder(t, corpus, files);
  return loadShelf(dir, join(dir, 'corpus'));
}
interface Ran { readonly status: number | null; readonly stdout: string; readonly stderr: string }
/** `siso …`, as somebody types it. */
const siso = (...args: readonly string[]): Ran => spawnSync(process.execPath, [join(ROOT, 'bin/siso.ts'), ...args], { encoding: 'utf8' });
/** `siso ask …` on the shelf that is loaded already. */
function ask(...args: readonly string[]): Ran {
  const said = { stdout: '', stderr: '' };
  const status = main(['ask', '--repo', ROOT, ...args], (s) => { said.stdout += s; }, (s) => { said.stderr += s; }, (repo, corpus) => {
    assert.deepEqual([repo, corpus], [ROOT, join(ROOT, 'corpus')]);
    return SHELF;
  });
  return { status, ...said };
}

describe('siso ask', () => {
  it('finds a right record in the first three, more often when the asker adds expert words', () => {
    assert.equal(answerable.length, 44);
    const plain = inTopThree(() => []), expert = inTopThree((q) => [str(q['also'])]);
    assert.ok(plain >= 28, `plain questions: ${plain} of 44`);
    assert.ok(expert >= 40, `with expert words: ${expert} of 44`);
  });

  it('says it does not know instead of offering a neighbour as the answer', () => {
    const claimed = unanswerable.filter((q) => SHELF.ask(str(q['q'])).known || SHELF.ask(str(q['q']), 5, [str(q['also'])]).known).map((q) => str(q['q']));
    assert.deepEqual(claimed, []);
    const text = formatAnswer(SHELF.ask('configure a bgp route reflector'));
    assert.match(text, /^We do not know yet/);
    assert.match(text, /--also/);
    assert.equal(SHELF.ask('how do we').known, false, 'a question with no topic has no answer');
  });

  it('answers the question that first showed the old searches were blind', () => {
    const r = SHELF.ask('how do I add a column to a big postgres table without locking it', 3, ['schema migration lock_timeout blocking lock']);
    assert.equal(r.known, true);
    assert.equal(r.answers[0]?.record.ref, 'rules.json#migrations-forward');
  });

  it('gives the same verdict however many answers are asked for, from the first three', () => {
    for (const q of [...answerable, ...unanswerable]) {
      for (const also of [[], [str(q['also'])]]) {
        const top = SHELF.ask(str(q['q']), 20, also), expected = top.answers.slice(0, 3).some((x) => x.answers);
        const verdicts = [1, 5].map((limit) => SHELF.ask(str(q['q']), limit, also));
        assert.deepEqual(verdicts.map((r) => r.known && !r.mapped), verdicts.map(() => expected), str(q['q']));
        assert.deepEqual(verdicts.map((r) => r.known), verdicts.map(() => top.known), str(q['q']));
      }
    }
  });

  it('does not count a match that comes fourth', (t) => {
    const loud = 'Pelican ponds, pelican ponds and shade, shade.';
    const louder = ['one', 'two', 'three'].map((n) => ({ id: `N-${n}`, mechanism: `Lesson ${n}`, principle: loud }));
    const match = { id: 'N-match', mechanism: 'Shade for a pelican', principle: `Ponds do well with it. ${'Plant willows along the south bank. '.repeat(9)}` };
    const verdict = (atoms: readonly Json[], limit: number): boolean => small(t, { atoms }).ask('pelican ponds shade', limit).known;
    assert.deepEqual(small(t, { atoms: [...louder, match] }).ask('pelican ponds shade', 20).answers.map((x) => x.answers), [false, false, false, true]);
    assert.deepEqual([1, 3, 4, 20].map((limit) => verdict([...louder, match], limit)), [false, false, false, false]);
    assert.deepEqual([1, 3, 4, 20].map((limit) => verdict([...louder.slice(1), match], limit)), [true, true, true, true], 'third is still counted');
  });

  it('lets the map answer first when no record does, and only when the map holds an answer', (t) => {
    const pond = { id: 'x/pond', question: 'How do you keep a pelican pond clean?', ideal: 'It cleans itself.' };
    const asks = (today: readonly Json[]) => small(t, { atoms: [{ id: 'N-1', mechanism: 'Pelican ponds need shade' }] }, {
      'GOALS/map/x.json': JSON.stringify({ problems: [{ ...pond, today }] }),
    }).ask('how do you keep a pelican pond clean');
    const empty = asks([]), full = asks([{ says: 'Let the water move.', sure: 'shown', from: 'https://example.org' }]);
    assert.deepEqual([empty.problem?.id, empty.known, empty.mapped, full.known, full.mapped], ['x/pond', false, false, true, true]);
    assert.match(formatAnswer(empty), /^We do not know yet/);
    const text = formatAnswer(full);
    assert.match(text, /^The bigger problem: How do you keep[\s\S]*Let the water move/);
    assert.match(text, /move[\s\S]*\nClosest records, which may not answer it:\n1\. Pelican ponds[\s\S]*\nToo broad\?/);
    const both = small(t, { atoms: [{ id: 'N-1', mechanism: 'Keep a pelican pond clean' }] }).ask('keep a pelican pond clean');
    assert.deepEqual([both.known, both.mapped], [true, false], 'a record that answers it needs no map');
  });

  it('leads every way of asking that is on the map to its own answer, and is not sure when two problems share one', () => {
    const map = loadMap(ROOT), lost = map.flatMap((p) => [p.question, ...p.asked].filter((q) => place(map, [q]).problem?.id !== p.id));
    assert.deepEqual([map.length > 100, lost], [true, []]);
    const [first = assert.fail(), second = assert.fail()] = map.map((p) => ({ ...p, asked: ['Is the heron late?', 'a newt'] }));
    const home = (problems: readonly Problem[], question: string): string => place(problems, [question]).problem?.id ?? '';
    assert.equal(home([first, second], 'is the heron late'), '', 'both have it');
    assert.equal(home([first, map[1] ?? second], 'late, that heron'), first.id, 'the same words in another order');
  });

  it('misleads nobody: with an expert\'s words the records answer, for a plain question only the map does', () => {
    const accepts = (row: Json) => (Array.isArray(row['accept']) ? row['accept'] : []).map((a) => str(a).toLowerCase().replace(/^(#\S+)$/, '$1 '));
    let right = 0, misled = 0;
    for (const q of answerable) {
      const { answers } = askSure(SHELF, str(q['q']), 5, [str(q['also'])]);
      const hit = answers.some(({ record: r }) => accepts(q).some((a) => `${r.ref} ${r.title} `.toLowerCase().includes(a)));
      right += hit ? 1 : 0;
      misled += !hit && answers.length > 0 ? 1 : 0;
      assert.deepEqual(askSure(SHELF, str(q['q'])).answers, [], str(q['q']));
    }
    assert.ok(right >= 34 && misled <= 2, `${right} right and ${misled} misled, of 44`);
  });

  it('shows no near miss unless asked to', (t) => {
    const today = [{ says: 'Let the water move.', sure: 'shown', from: 'x' }];
    const pond = { id: 'x/pond', question: 'How do you keep a pelican pond clean?', ideal: 'It cleans itself.', today };
    const atoms = ['Pelican ponds need shade', 'Feed herons at noon', 'Feed herons at noon in winter', 'Herons at rest'];
    const shelf = small(t, { atoms: atoms.map((mechanism, i) => ({ id: `N-${i}`, mechanism })) },
      { 'GOALS/map/x.json': JSON.stringify({ problems: [pond] }) });
    const titles = (...a: Parameters<typeof askSure>) => askSure(...a).answers.map((x) => x.record.title);
    const plain = askSure(shelf, 'keep a pelican pond clean');
    assert.deepEqual([plain.known, plain.mapped, plain.answers, plain.near], [true, true, [], []], 'the map answers');
    assert.ok(shelf.ask('keep a pelican pond clean').answers.length > 0, 'there was a near miss to hide');
    const named = askSure(shelf, 'tidy', 5, ['x/pond']);
    assert.deepEqual([named.mapped, named.answers], [true, []], 'the name of a problem is not an expert\'s word');
    const waits = askSure(shelf, 'feed herons at noon');
    assert.deepEqual([waits.known, waits.answers], [false, []], 'a record waits for the expert\'s words');
    assert.deepEqual(titles(shelf, 'when do birds eat', 5, ['feed herons at noon']).toSorted(), ['Feed herons at noon', 'Feed herons at noon in winter']);
    assert.equal(titles(shelf, 'when do birds eat', 1, ['feed herons at noon']).length, 1);
    const both = askSure(shelf, 'keep a pelican pond clean', 5, ['feed herons at noon']);
    assert.deepEqual([both.known, both.mapped, both.answers.length], [true, false, 2], 'a record that answers comes before the map');
    assert.deepEqual([both.problem?.id, askSure(shelf, 'bgp route reflector', 5, ['ibgp mesh']).known], ['x/pond', false]);
  });

  it('marks a dead end as one', () => {
    assert.match(formatAnswer(SHELF.ask('should a small team use bazel or nix', 3)), /DO NOT: Bazel/);
  });

  it('lists a record once when two loaders read the same file', () => {
    const ids = SHELF.records.map((r) => `${r.ref.replace('corpus:', 'corpus/')} ${r.title}`);
    assert.equal(new Set(ids).size, ids.length);
  });

  it('reads one word in its different forms as the same word', () => {
    for (const forms of [
      ['cache', 'cached', 'caching', 'caches'], ['migrate', 'migration', 'migrations', 'migrating'], ['retry', 'retries'], ['run', 'running'],
    ]) {
      assert.equal(new Set(forms.map(stem)).size, 1, forms.map((f) => `${f}=${stem(f)}`).join(' '));
    }
    for (const word of ['status', 'process', 'analysis', 'bus']) assert.equal(stem(word), word);
    assert.notEqual(stem('notion'), stem('note'), 'a product is not a note');
    assert.deepEqual(['securely', 'slowly', 'apply', 'safely'].map(stem), ['secur', 'slow', 'apply', 'saf']);
    assert.deepEqual(words('Postgres, pg & a postgresql index'), ['postgr', 'postgr', 'postgr', 'index']);
    assert.deepEqual(spoken('How do things get worse in a CI job? The thing uses 9 jobs'), ['ci', 'job', 'jobs'], 'filler goes, in either number');
  });

  it('finds a corpus file the index does not list yet, and titles a record by what it says', (t) => {
    const shelf = small(t, { atoms: [{ id: 'N-1', mechanism: 'Pelican queue drains slowly under backpressure', physics: 'one consumer holds the lease' }] });
    const r = shelf.ask('why does the pelican queue drain slowly');
    assert.equal(r.known, true);
    assert.equal(r.answers[0]?.record.title, 'Pelican queue drains slowly under backpressure');
  });

  it('exits 0 with an answer, 1 without one, 2 on bad usage; JSON says `known` and exits 0', (t) => {
    const hit = ask('--json', 'our tests fail randomly and pass when rerun', '--also', 'flaky tests quarantine'), body = parseJsonText(hit.stdout) as Json;
    assert.equal(hit.status, 0, hit.stderr);
    assert.equal(body['schema'], 'siso.kb-ask/1');
    assert.ok(objs(body['answers']).every((a) => str(a['ref']) !== '' && str(a['title']) !== ''));
    assert.equal(ask('configure a bgp route reflector').status, 1);
    const miss = ask('--json', 'configure a bgp route reflector');
    assert.deepEqual([miss.status, (parseJsonText(miss.stdout) as Json)['known']], [0, false]);
    assert.equal(ask('--limit', '0', 'anything').status, 2);
    // The process itself, on a shelf that is read in no time.
    const typed = siso('ask', '--repo', folder(t, { atoms: [] }), 'configure a bgp route reflector'), bare = siso('ask');
    assert.deepEqual([typed.status, bare.status], [1, 2], typed.stderr);
    assert.match(typed.stdout, /^We do not know yet/);
    assert.match(bare.stderr, /ask <question.*\| query <term/s);
  });

  it('takes one answer or several phrasings through the one `siso` command, and reads the corpus', () => {
    const answers = (r: Ran): Json[] => {
      assert.equal(r.status, 0, r.stderr);
      return objs((parseJsonText(r.stdout) as Json)['answers']);
    };
    const phrasings = ['--also', 'schema migration lock_timeout blocking lock', '--also', 'forward only database migration'];
    const [first, ...rest] = answers(ask('--json', '--limit', '1', 'how do I add a column', ...phrasings));
    assert.deepEqual([str(first?.['ref']), rest.length], ['rules.json#migrations-forward', 0]);
    assert.ok(answers(siso('ask', '--json', '--limit', '20', '--near', 'flaky tests quarantine')).some((a) => str(a['ref']).startsWith('corpus:')));
    assert.deepEqual(answers(ask('--json', 'flaky tests quarantine')), [], 'no expert words, no record');
  });

  it('gives `siso reason` the same answer, and finds every failed approach we recorded by its name', (t) => {
    const today = [{ says: 'Let the water move.', sure: 'shown', from: 'x' }];
    const pond = { id: 'x/pond', question: 'How do you keep a pelican pond clean?', ideal: 'It cleans itself.', today };
    const repo = folder(t, { atoms: [] }, { 'GOALS/map/x.json': JSON.stringify({ problems: [pond] }) });
    const say = (verb: string): string => siso(verb, '--repo', repo, 'keep a pelican pond clean').stdout;
    assert.match(ask('refund and double entry').stdout, /trust\/money/);
    const reasoned = say('reason');
    assert.match(reasoned, /x\/pond/);
    assert.equal(reasoned, say('ask'));
    const tried = objs((readJson(join(ROOT, 'corpus/SOURCES.json')) as Json)['failedExperiments']);
    assert.ok(tried.length >= 23);
    const lost = tried.filter((x) => {
      const r = SHELF.ask(str(x['title']), 3, [str(x['title'])]);
      return !(r.known && r.answers.some((a) => a.record.ref.endsWith(`#${str(x['id'])}`)));
    });
    assert.deepEqual(lost.map((x) => str(x['id'])), []);
  });

  it('reads two words that are one, and leaves real logs alone', () => {
    const said = spoken('People get logged out, then the page timed out while I set up a roll back');
    assert.deepEqual(said, ['people', 'logout', 'page', 'timeout', 'setup', 'rollback']);
    assert.deepEqual(spoken('errors in the logs in production, and the log format'), ['errors', 'logs', 'production', 'log', 'format']);
    assert.deepEqual(spoken('move it back, then roll'), ['move', 'back', 'roll'], 'the second word counts only after its first');
    assert.deepEqual([...new Set(words('login, log in, signing up and authentication'))], words('login'));
  });

  it('leaves a short word alone', () => {
    assert.deepEqual(['ties', 'aws', 'use'].map(stem), ['tie', 'aws', 'use']);
  });

  it('finds a record through another word for the same idea', (t) => {
    const pairs = [
      ['flaky', 'intermittent'], ['idempotent', 'idempotency'], ['judge', 'evaluator'], ['licence', 'license'], ['agent', 'subagent'],
    ] as const;
    const shelf = small(t, { atoms: pairs.map(([word], i) => ({ id: `N-${i}`, mechanism: `${word} pelican number ${i}` })) });
    for (const [i, [, asked]] of pairs.entries()) assert.equal(shelf.ask(asked).answers[0]?.record.ref, `corpus:strata/new.json#N-${i}`, asked);
  });

  it('weighs a rare word above a common one, and names the words nobody has written about', (t) => {
    const shelf = small(t, {
      atoms: [{ id: 'N-1', mechanism: 'Pelican queue', evidence: ['src/cats.ts', 'foo.tsbuildinfo'] }, { id: 'N-2', mechanism: 'Heron queue' }],
    });
    const r = shelf.ask('x pelican zebra mechanism undefined typescript');
    assert.deepEqual(r.missing, ['zebra', 'mechanism', 'undefined', 'typescript'], 'field names, .ts extensions and stray letters are not words');
    assert.deepEqual(shelf.ask('cats tsbuildinfo').missing, []);
    const found = Math.log(1 + 2 / 1.5), absent = Math.log(1 + 2 / 0.5);
    assert.equal(shelf.ask('pelican zebra').answers[0]?.cover.toFixed(6), (found / (found + absent)).toFixed(6));
    assert.equal(shelf.ask('pelican queue', 5, ['how do we']).answers[0]?.cover, 1, 'a phrasing with no topic changes nothing');
  });

  it('does not call one shared word an answer when the asker said more', (t) => {
    const shelf = small(t, { atoms: [{ id: 'N-1', mechanism: 'Pelican queue' }, { id: 'N-2', mechanism: 'Heron nest' }] });
    assert.equal(shelf.ask('pelican').known, true, 'one word was all that was asked');
    assert.equal(shelf.ask('pelican', 5, ['heron zebra']).known, false, 'the expert words say the question is about something else');
    assert.equal(shelf.ask('pelican', 5, ['pelican queue']).known, true);
  });

  it('does not call one shared word an answer when the asker said more', (t) => {
    const shelf = small(t, { atoms: [{ id: 'N-1', mechanism: 'Pelican queue' }, { id: 'N-2', mechanism: 'Heron nest' }] });
    assert.equal(shelf.ask('pelican').known, true, 'one word was all that was asked');
    assert.equal(shelf.ask('pelican', 5, ['heron zebra']).known, false, 'the expert words say the question is about something else');
    assert.equal(shelf.ask('pelican', 5, ['pelican queue']).known, true);
  });

  it('returns as many answers as asked for, best first', (t) => {
    const shelf = small(t, { atoms: Array.from({ length: 30 }, (_, i) => ({ id: `N-${i}`, mechanism: `Pelican fact ${i}` })) });
    assert.equal(shelf.ask('pelican', 30).answers.length, 30);
    for (const q of answerable) {
      const scores = SHELF.ask(str(q['q']), 10).answers.map((a) => a.score);
      assert.deepEqual(scores, scores.toSorted((a, b) => b - a), str(q['q']));
    }
  });

  it('says what a record says: its reason, or else its longest sentence', (t) => {
    const reason = 'one consumer has a lease.', longest = 'the longest sentence this record holds';
    assert.equal(reason.length, 25);
    const shelf = small(t, { atoms: [
      { id: 'N-1', mechanism: 'Pelican queue', finding: reason, remark: `${longest}, by far` },
      { id: 'N-2', mechanism: 'Heron nests are tall', aside: 'two words', remark: longest },
    ] });
    assert.equal(answerLines(shelf.ask('pelican', 1))[0]?.says, reason);
    assert.equal(answerLines(shelf.ask('heron', 1))[0]?.says, longest);
  });

  it('prints rules, decisions and dead ends in full, and only a dead end says when to look again', (t) => {
    const sentence = `Herons ${'wade slowly and '.repeat(20)}stop.`;
    const shelf = small(t, { archivedDoNotBuildOn: ['toucan-router is archived upstream'] }, {
      'rules.json': JSON.stringify({
        rules: [{ id: 'pelican-first', rule: 'Feed the birds in order', incident: 'Two birds fought over one fish in the pond' }],
      }),
      'docs/adr/0001-heron.md': `# Herons go second\n\n${sentence}\n`,
    });
    assert.equal(formatAnswer(shelf.ask('pelican', 1)), [
      '1. Feed the birds in order [ENFORCED]', '   Two birds fought over one fish in the pond', '   from: rules.json#pelican-first', '',
    ].join('\n'));
    assert.equal(formatAnswer(shelf.ask('toucan', 1)), [
      '1. DO NOT: toucan-router is archived upstream [ARCHIVED]', '   toucan-router is archived upstream',
      '   reopen if: evidence upstream is maintained and license-safe', '   from: corpus:strata/new.json#toucan-router', '',
    ].join('\n'));
    const [heron] = answerLines(shelf.ask('heron', 1));
    assert.deepEqual([heron?.title, heron?.status, heron?.ref, heron?.reopen], ['Herons go second', 'DECIDED', 'docs/adr/0001-heron.md', '']);
    assert.ok(heron?.says.startsWith('Herons wade') && heron.says.length <= 200, `${heron?.says.length} characters`);
    assert.equal(formatAnswer(shelf.ask('how do we')), 'We do not know yet: none of 3 records clearly answers this. Go on with what you know, or research it.\n'
      + 'Ask again with --also "<the words an expert would use>": our records only answer to those. --near shows the closest misses.\n'
      + 'It is a gap: add what you learn to corpus/.\n');
  });
});
