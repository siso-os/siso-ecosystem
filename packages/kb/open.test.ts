// Open questions and the blocks trades pay for: shown when close, silent when not, and never taken for an answer. Every row is made up.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { loadFeeds } from './feeds.ts';
import { formatNext, loadMap, nextUp } from './map.ts';
import { loadOpen, openNear } from './open.ts';
import { isObj, parseJsonText, readJson, type Json } from './parse.ts';
import { formatWanted, toBlocks, toDemand, wanted } from './wanted.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const asked = (id: string, title: string, more: Json = {}): Json => ({
  kind: 'question', id, title, says: `Try ${id} twice.`, who: ['A bank'], against: [], url: 'https://example.org/q', date: '', words: '', on: [], ...more,
});
function feeds(t: TestContext, ...rows: readonly Json[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'ask-open-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'questions.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  return dir;
}

describe('open questions beside siso ask', () => {
  const pelicans = asked('GQ-1', 'Can a pelican registry survive two concurrent migrations without a lock?');

  it('names the nearest one with its cheapest test, and does not count it as an answer or a voice', (t) => {
    const dir = feeds(t, pelicans, asked('GQ-2', 'Which lunch keeps a team awake?'));
    const kb = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, 'bin/siso-kb.ts'), 'ask', 'how does a pelican registry survive migrations?', '--feeds', dir, ...args],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, SISO_ASKED: '' } });
    const plain = kb(), r = parseJsonText(kb('--json').stdout);
    assert.equal(plain.status, 1, 'an open question is not an answer');
    assert.match(plain.stdout, /Nobody has settled this one yet: Can a pelican registry [^\n]+ \(GQ-1\)\n {2}The cheapest test that would: Try GQ-1 twice\.\n/);
    assert.ok(isObj(r) && isObj(r['open']));
    assert.deepEqual([r['known'], r['leads'], r['open']['id']], [false, [], 'GQ-1']);
    assert.deepEqual(loadFeeds(dir), []);
  });

  it('stays silent when nothing is close, and drops a question with no test', (t) => {
    const rows = loadOpen(feeds(t, pelicans, asked('GQ-3', 'Is there a test for walrus sharding?', { says: ' ' }), { kind: 'claim', title: 'A pelican', says: 'x' }));
    assert.deepEqual(rows.map((r) => r.id), ['GQ-1']);
    assert.equal(openNear(rows, ['how do we paint the shed?'], null), null);
    assert.equal(openNear(rows, ['what does a pelican eat for lunch?'], null), null, 'one shared word is a coincidence');
    assert.equal(openNear(rows, ['does a pelican survive?'], null), null, 'with no problem in common, two words are not enough');
    assert.equal(openNear(rows, ['how do we'], null), null);
  });

  it('lets a tie to the asker\'s own problem win over a closer wording elsewhere', (t) => {
    const rows = loadOpen(feeds(t, pelicans, asked('GQ-4', 'How should a pelican registry be merged by many hands?', { on: ['minds/same-files'] })));
    const question = ['a pelican registry, concurrent migrations and a lock'];
    assert.equal(openNear(rows, question, 'minds/same-files')?.id, 'GQ-4');
    assert.equal(openNear(rows, question, null)?.id, 'GQ-1');
  });

  it('sits under the problem it belongs to in the list of what to work on next', (t) => {
    const work = nextUp(loadMap(ROOT), [], 200), rows = loadOpen(feeds(t, asked('GQ-5', 'Do many agents on the same files collide less with leases?', { on: ['minds/same-files'] })));
    const list = formatNext(work, rows);
    assert.match(list, /\(minds\/same-files\)\n(?: {3}[^\n]+\n)+ {3}God Questions on it: 1\. The nearest: Do many agents [^\n]+ \(GQ-5\)\n {5}Cheapest test: Try GQ-5 twice\./);
    assert.equal(list.match(/God Questions on it/g)?.length, 1);
    assert.doesNotMatch(formatNext(work), /God Questions/);
  });
});

describe('business blocks beside what trades pay for', () => {
  const demand = toDemand({ read: '2026-12-24', trades: 3, jobs: [
    { id: 'crm', name: 'CRM', trades: ['vets', 'cafes'], paid: 9, best: 'Twenty' }, { id: 'booking', name: 'Booking', trades: ['vets', 'cafes', 'gyms'], paid: 4, best: '' },
    { id: 'tills', name: 'Tills', trades: ['cafes'], paid: 2, best: 'Odoo' }, { id: 'fonts', name: 'Fonts', trades: [], paid: 50, best: '' },
  ] });
  assert.ok(demand);
  const block = (id: string, status: string, ...jobs: string[]): Json => ({ id, name: id.toUpperCase(), status, jobs });
  const blocks = toBlocks({ blocks: [block('crm', 'net-new', 'crm'), block('book', 'partial', 'booking', 'crm'), block('done', 'built', 'booking'), block('base', 'net-new')] });

  it('puts the unbuilt block most trades need first, and names what no block does', () => {
    const w = wanted(blocks, demand);
    assert.deepEqual(w.next.map((n) => [n.block.id, n.trades, n.paid]), [['book', 3, 13], ['crm', 2, 9]]);
    assert.deepEqual([w.uncovered.map((j) => j.id), w.lost], [['tills'], []]);
    assert.match(formatWanted(blocks, demand, '2026-12-25'), /1\. BOOK \(book\), half built\n {3}3 of 3 trades need it, and 13 paid products sell it\. Best open source: Twenty\.\n2\. CRM [\s\S]+: Tills \(1\)\.\n$/);
  });

  it('says so when the list is old, and when a block names a job the hub dropped', () => {
    const late = formatWanted([...blocks, ...toBlocks({ blocks: [block('gone', 'net-new', 'faxes')] })], demand, '2026-12-30');
    assert.match(late, /no longer has these jobs[^\n]+: faxes\.\n/);
    assert.match(late, /This list is 6 days old: the daily job com\.siso\.bedrock-feeds has stopped\.\n$/);
    assert.equal(formatWanted(blocks, toDemand({ jobs: [] }), '2026-12-24'), '');
  });

  it('has the jobs of all 25 blocks, or a plain empty list for a part nobody sells', () => {
    const file = readJson(join(ROOT, 'corpus/store/starter-25-blocks.json'));
    assert.ok(isObj(file) && Array.isArray(file['blocks']));
    assert.deepEqual(file['blocks'].filter((b) => !isObj(b) || !Array.isArray(b['jobs'])), []);
    assert.deepEqual(toBlocks(file).filter((b) => b.jobs.length === 0).map((b) => b.id), ['capability-rbac', 'outbox-events', 'sovereign-deploy', 'audit-trail', 'stream-relay']);
    assert.match(readFileSync(join(ROOT, 'corpus/store/store-schema.json'), 'utf8'), /"category", "jobs", "status"/);
  });
});
