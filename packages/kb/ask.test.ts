// ask over the real corpus: the right record comes near the top, an uncovered question gets "we do not know yet", and
// every corpus file is searchable whether or not the index has caught up with it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { formatAnswer, loadShelf, stem } from './index.ts';
import { objs, parseJsonText, readJson, str, type Json } from './parse.ts';

const ROOT = resolve(import.meta.dirname, '../..');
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
  });

  it('finds a corpus file the index does not list yet, and titles a record by what it says', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'siso-ask-'));
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    mkdirSync(join(dir, 'corpus/strata'), { recursive: true });
    writeFileSync(join(dir, 'corpus/corpus-index.json'), JSON.stringify({ entries: [] }));
    writeFileSync(join(dir, 'corpus/strata/new.json'), JSON.stringify({
      atoms: [{ id: 'N-1', mechanism: 'Pelican queue drains slowly under backpressure', physics: 'one consumer holds the lease' }],
    }));
    const r = loadShelf(dir, join(dir, 'corpus')).ask('why does the pelican queue drain slowly');
    assert.equal(r.known, true);
    assert.equal(r.answers[0]?.record.title, 'Pelican queue drains slowly under backpressure');
  });

  it('exits 0 with an answer, 1 without one, 2 on bad usage; JSON says `known` and exits 0', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, 'bin/siso-kb.ts'), 'ask', '--repo', ROOT, ...args], { encoding: 'utf8' });
    const hit = run('--json', 'our tests fail randomly and pass when rerun', '--also', 'flaky tests quarantine'), body = parseJsonText(hit.stdout) as Json;
    assert.equal(hit.status, 0, hit.stderr);
    assert.equal(body['schema'], 'siso.kb-ask/1');
    assert.ok(objs(body['answers']).every((a) => str(a['ref']) !== '' && str(a['title']) !== ''));
    assert.equal(run('configure a bgp route reflector').status, 1);
    const miss = run('--json', 'configure a bgp route reflector');
    assert.deepEqual([miss.status, (parseJsonText(miss.stdout) as Json)['known']], [0, false]);
    assert.equal(run('--limit', '0', 'anything').status, 2);
    assert.equal(run().status, 2);
  });
});
