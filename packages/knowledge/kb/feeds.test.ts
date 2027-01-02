// Feeds: what people outside say is found by topic, lifted by backing, shown with a name and a link, and never makes a
// question known. Everyone named here is invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { formatAnswer, loadShelf } from './ask.ts';
import { listen, loadFeeds } from './feeds.ts';
import { objs, parseJsonText, str, type Json } from './parse.ts';

process.env['SISO_ASKED'] = ''; // a test's question is nobody's question
const ROOT = resolve(import.meta.dirname, '../../..');
const LINK = 'https://example.org/talk';
const crowd = (n: number): string[] => Array.from({ length: n }, (_, i) => `Person ${i + 1}`);
const said = (title: string, more: Json = {}): Json => ({
  kind: 'claim', title, says: '', who: [`Speaker on ${title}`], against: [], url: LINK, date: '2026-01-02', words: '', ...more,
});

function folder(t: TestContext, files: Record<string, readonly (Json | string)[]>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ask-feeds-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const [name, rows] of Object.entries(files)) {
    writeFileSync(join(dir, name), rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'));
  }
  return dir;
}
const feed = (t: TestContext, ...rows: readonly (Json | string)[]): string => folder(t, { 'a.jsonl': rows });
const heard = (dir: string, question: string, also: string[] = [], limit = 3): string[] =>
  listen(loadFeeds(dir), [question, ...also], limit).map((v) => v.title);

describe('feeds beside siso ask', () => {
  it('reads every .jsonl file in name order and nothing else', (t) => {
    const dir = folder(t, { 'b.jsonl': [said('second')], 'a.jsonl': [said('first')], 'notes.txt': [said('not a feed')] });
    assert.deepEqual(loadFeeds(dir).map((r) => r.voice.title), ['first', 'second']);
    assert.deepEqual(loadFeeds(join(dir, 'missing')), []);
  });

  it('drops a row nobody could check: no claim, no name, no link, or not JSON', (t) => {
    const dir = feed(t, said(' '), said('no name', { who: [] }), said('blank name', { who: [' '] }), said('no link', { url: '' }),
      said('local link', { url: 'file:///etc/passwd' }), '{broken', said('kept', { who: ['Ada Example', 'Ada Example'], says: ` ${'x'.repeat(400)}` }));
    const rows = loadFeeds(dir);
    assert.deepEqual(rows.map((r) => r.voice.title), ['kept']);
    assert.deepEqual(rows[0]?.voice.who, ['Ada Example'], 'one person counts once');
    assert.equal(rows[0]?.voice.says, `${'x'.repeat(319)}…`);
  });

  it('finds a claim in different words, and through the expert phrasing', (t) => {
    const dir = feed(t, said('Quarantine flaky specs before they block a merge'), said('Paint the shed blue'));
    assert.deepEqual(heard(dir, 'how do we quarantine flakes'), ['Quarantine flaky specs before they block a merge']);
    assert.deepEqual(heard(dir, 'the build goes red for no reason'), []);
    assert.deepEqual(heard(dir, 'the build goes red for no reason', ['quarantine flaky']), ['Quarantine flaky specs before they block a merge']);
    assert.deepEqual(heard(dir, 'how do we'), [], 'a question with no topic hears nobody');
  });

  it('needs the claim itself to be about the question, not only the quote under it', (t) => {
    const quote = { says: '"we shard the ledger and rebalance the pelicans"' };
    const dir = feed(t, said('Rebalance a sharded ledger slowly', quote), said('Lunch was good', quote), said('A ledger is a book', quote));
    assert.deepEqual(heard(dir, 'rebalance sharded ledger'), ['Rebalance a sharded ledger slowly']);
  });

  it('puts the claim more people back first, up to a point', (t) => {
    const one = said('Sandbox agent code'), four = said('Sandbox all agent code', { who: crowd(4) });
    assert.deepEqual(heard(feed(t, one, four), 'sandbox agent code'), ['Sandbox all agent code', 'Sandbox agent code']);
    const eight = said('Sandbox code from eight', { who: crowd(8) }), many = said('Sandbox code from many', { who: crowd(60) });
    assert.deepEqual(heard(feed(t, eight, many), 'sandbox code'), ['Sandbox code from eight', 'Sandbox code from many'], 'a crowd past eight adds nothing');
    const claim = said('Rotate signing keys nightly'), quote = said('Rotate signing tyres', { words: 'keys' });
    assert.deepEqual(heard(feed(t, quote, claim), 'rotate signing keys'), ['Rotate signing keys nightly', 'Rotate signing tyres'],
      'saying it beats a quote of it');
  });

  it('counts a rare word for more than a common one, wherever each is written', (t) => {
    const common = Array.from({ length: 40 }, (_, i) => said(`Deploy note ${i}`, { words: 'on friday' }));
    const dir = feed(t, ...common, said('Deploy walrus'), said('Friday walrus', { who: crowd(2) }), said('Deploy friday'));
    assert.deepEqual(heard(dir, 'deploy walrus friday', [], 9), ['Friday walrus', 'Deploy walrus'], 'two common words together do not carry it');
  });

  it('needs two of the words in the claim, unless the question has only one', (t) => {
    const dir = feed(t, said('Walrus facts', { words: 'feeding a zebrafinch' }));
    assert.deepEqual([heard(dir, 'walrus zebrafinch'), heard(dir, 'walrus')], [[], ['Walrus facts']]);
  });

  it('leaves out a long claim that only touches the question in passing', (t) => {
    const nine = 'Ada ships quickly because small sandbox teams review generated code', ten = `${nine} daily`;
    assert.deepEqual(heard(feed(t, said(nine), said(ten)), 'sandbox code'), [nine], 'two words of nine are enough, two of ten are not');
  });

  it('lets a fuller phrasing win over a question that is only one word', (t) => {
    const dir = feed(t, said('Log everything', { who: crowd(8) }), said('Exclude sensitive data'), said('Exclude sensitive data from a log'));
    assert.deepEqual(heard(dir, 'what should I log', ['exclude sensitive data']),
      ['Exclude sensitive data', 'Exclude sensitive data from a log', 'Log everything']);
  });

  it('gives each speaker one turn, with their closest claim', (t) => {
    const ada = { who: ['Ada Example'] };
    const dir = feed(t, said('Sandbox tools', { ...ada, words: 'code' }), said('Sandbox code', ada), said('Sandbox code always', ada),
      said('Sandbox the code', { who: ['Bo Example'] }));
    assert.deepEqual(heard(dir, 'sandbox code'), ['Sandbox code', 'Sandbox the code']);
  });

  it('returns no more than asked for', (t) => {
    const dir = feed(t, ...['one', 'two', 'three', 'four', 'five'].map((n) => said(`Sandbox code ${n}`)));
    assert.deepEqual([heard(dir, 'sandbox code', [], 2).length, loadShelf(dir, null, dir).ask('sandbox code').heard.length], [2, 3]);
  });

  it('never turns an unknown question into a known one, and says whose words these are', (t) => {
    const dir = feed(t, said('Feed the pelican often', { says: 'It gets hungry.', who: crowd(6), against: ['Bo Example'] }),
      said('Weigh the pelican', { who: crowd(4), date: '' }));
    const quiet = loadShelf(dir, null).ask('how often to feed the pelican'), r = loadShelf(dir, null, dir).ask('how often to feed the pelican');
    assert.deepEqual([r.known, r.answers, quiet.heard], [false, quiet.answers, []]);
    const text = formatAnswer(r);
    assert.match(text, /^We do not know yet/);
    assert.ok(text.endsWith([
      '\nWhat others say. Leads to test, not proven here:', '- Feed the pelican often', '  It gets hungry.',
      '  said by: Person 1, Person 2, Person 3 and 3 more (2026-01-02)', '  disagrees: Bo Example', `  from: ${LINK}`, '',
    ].join('\n')), text);
    assert.ok(formatAnswer(loadShelf(dir, null, dir).ask('weigh the pelican'))
      .endsWith(`- Weigh the pelican\n  said by: Person 1, Person 2, Person 3, Person 4\n  from: ${LINK}\n`));
    assert.doesNotMatch(formatAnswer(quiet), /What others say/);
  });

  it('shows them after an answer of our own too', (t) => {
    const dir = feed(t, said('Drain the pelican queue slowly'));
    mkdirSync(join(dir, 'corpus'));
    writeFileSync(join(dir, 'corpus', 'own.json'), JSON.stringify({ atoms: [{ id: 'N-1', mechanism: 'The pelican queue drains slowly' }] }));
    writeFileSync(join(dir, 'corpus', 'corpus-index.json'), JSON.stringify({ entries: [{ path: 'own.json' }] }));
    const r = loadShelf(dir, join(dir, 'corpus'), dir).ask('drain the pelican queue');
    assert.equal(r.known, true);
    assert.match(formatAnswer(r), /^1\. The pelican queue drains slowly[^]*\nWhat others say[^]*- Drain the pelican queue slowly/);
  });

  it('is read by the command from --feeds, or from SISO_ASK_FEEDS', (t) => {
    const dir = feed(t, said('Feed the zebrafinch twice a day'));
    const run = (env: Record<string, string>, ...args: string[]): string[] => {
      const r = spawnSync(process.execPath, [join(ROOT, 'bin/siso-kb.ts'), 'ask', '--json', '--repo', ROOT, 'feed a zebrafinch', ...args],
        { encoding: 'utf8', env: { ...process.env, ...env } });
      assert.equal(r.status, 0, r.stderr);
      return objs((parseJsonText(r.stdout) as Json)['leads']).map((v) => str(v['title']));
    };
    const nowhere = join(dir, 'missing');
    assert.deepEqual(run({ SISO_ASK_FEEDS: dir }), ['Feed the zebrafinch twice a day']);
    assert.deepEqual(run({ SISO_ASK_FEEDS: nowhere }, '--feeds', dir), ['Feed the zebrafinch twice a day']);
    assert.deepEqual(run({ SISO_ASK_FEEDS: dir }, '--feeds', nowhere), []);
    mkdirSync(join(dir, '.siso', 'ask-feeds'), { recursive: true });
    writeFileSync(join(dir, '.siso', 'ask-feeds', 'home.jsonl'), JSON.stringify(said('Feed the zebrafinch at home')));
    const { SISO_ASK_FEEDS: _set, ...bare } = process.env;
    const home = spawnSync(process.execPath, [join(ROOT, 'bin/siso-kb.ts'), 'ask', '--repo', ROOT, 'feed a zebrafinch'],
      { encoding: 'utf8', env: { ...bare, HOME: dir } });
    assert.match(home.stdout, /- Feed the zebrafinch at home/, 'with nothing set it reads ~/.siso/ask-feeds');
  });
});
