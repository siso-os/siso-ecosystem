import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ciMain } from './cli.ts';
import { evictWarm, parseBytes, touchWarmEntry, type WarmEvictOptions, type WarmEvictReport } from './warm-evict.ts';

const NOW = Date.UTC(2026, 0, 10), HOUR = 3_600_000, BIG = 256 * 1024;
const GONE = 4_000_001;

/** `pr/<n>` for each number of hours since it was used, each with one file of BIG bytes. */
function warm(t: TestContext, hours: Readonly<Record<string, number>>) {
  const root = mkdtempSync(join(tmpdir(), 'warm-evict-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const put = (name: string, text: string | Buffer): string => {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  /** Dates of the folder and of all in it. */
  const age = (name: string, idle: number): void => {
    const at = (NOW - idle * HOUR) / 1000, path = join(root, name);
    for (const one of readdirSync(path, { recursive: true, encoding: 'utf8' })) utimesSync(join(path, one), at, at);
    utimesSync(path, at, at);
  };
  for (const [name, idle] of Object.entries(hours)) {
    put(`pr/${name}/deep/data`, Buffer.alloc(BIG, name));
    age(`pr/${name}`, idle);
  }
  const evict = (more: Partial<WarmEvictOptions> = {}): WarmEvictReport =>
    evictWarm({ root, maxBytes: 0, now: NOW, apply: true, alive: (pid) => pid !== GONE, ...more });
  return { root, put, age, evict, left: () => readdirSync(join(root, 'pr')).toSorted() };
}
const fates = ({ entries }: WarmEvictReport): Record<string, string> => Object.fromEntries(entries.map(({ name, fate }) => [name, fate]));

test('the least recently used go first, only as many as needed, and a dry run says the same and touches nothing', (t) => {
  const { evict, left } = warm(t, { a: 5, b: 50, c: 20 });
  const want = { 'pr/b': 'would-evict', 'pr/c': 'fits', 'pr/a': 'fits' };
  const dry = evict({ maxBytes: 2.5 * BIG, apply: false });
  assert.deepEqual(fates(dry), want);
  assert.deepEqual(left(), ['a', 'b', 'c']);
  const done = evict({ maxBytes: 2.5 * BIG });
  assert.deepEqual(fates(done), { ...want, 'pr/b': 'evicted' });
  assert.deepEqual([done.bytesBefore, done.bytesAfter, done.withinBudget], [dry.bytesBefore, dry.bytesAfter, true]);
  assert.ok(done.bytesBefore - done.bytesAfter >= BIG);
  assert.deepEqual(left(), ['a', 'c']);
  assert.deepEqual(fates(evict({ maxBytes: Infinity, maxIdleMs: 10 * HOUR })), { 'pr/c': 'evicted', 'pr/a': 'fits' });
});

test('an entry that somebody holds stays, however old and however full the disk', (t) => {
  const { root, put, age, evict, left } = warm(t, { live: 99, far: 99, unsaid: 99, dead: 99, fresh: 99, named: 99, touched: 99 });
  put('pr/live/deep/job.lock', String(process.pid));
  put('pr/far/slot.pid', JSON.stringify({ pid: GONE, host: `not-${hostname()}` }));
  put('pr/unsaid/lock', '');
  put('pr/dead/job.lock', JSON.stringify({ pid: GONE, host: hostname() }));
  for (const name of ['live', 'far', 'unsaid', 'dead']) age(`pr/${name}`, 99);
  // The owner looks dead, but the lock was just taken: it may be a process of another container.
  put('pr/fresh/job.lock', String(GONE));
  utimesSync(join(root, 'pr/fresh/job.lock'), NOW / 1000 - 5, NOW / 1000 - 5);
  touchWarmEntry(join(root, 'pr/touched'));
  utimesSync(join(root, 'pr/touched/.last-used'), NOW / 1000 - 5, NOW / 1000 - 5);
  for (const name of ['fresh', 'touched']) utimesSync(join(root, 'pr', name), NOW / 1000 - 99 * 3600, NOW / 1000 - 99 * 3600);
  const report = evict({ keep: ['pr/named'], maxIdleMs: HOUR });
  assert.deepEqual(fates(report), {
    'pr/live': 'locked', 'pr/far': 'locked', 'pr/unsaid': 'locked', 'pr/dead': 'evicted', 'pr/fresh': 'locked', 'pr/named': 'kept', 'pr/touched': 'recent',
  });
  assert.equal(report.withinBudget, false);
  assert.deepEqual(left(), ['far', 'fresh', 'live', 'named', 'touched', 'unsaid']);
});

test('a job that takes the entry while it is being removed gets it back whole', (t) => {
  const { root, evict, left } = warm(t, { a: 50 });
  const report = evict({ renamed: (path) => { writeFileSync(join(path, 'job.lock'), String(process.pid)); } });
  assert.deepEqual([fates(report), report.bytesAfter], [{ 'pr/a': 'locked' }, report.bytesBefore]);
  assert.deepEqual(left(), ['a']);
  assert.ok(existsSync(join(root, 'pr/a/deep/data')));
});

test('links are not followed, and bytes with a link elsewhere are not said to be freed', (t) => {
  const { root, put, age, evict, left } = warm(t, { a: 50, b: 40 });
  const outside = put('elsewhere/precious', 'x'), shared = put('store/blob', Buffer.alloc(BIG, 1));
  linkSync(shared, join(root, 'pr/a/blob'));
  symlinkSync(dirname(outside), join(root, 'pr/a/out'));
  symlinkSync(dirname(outside), join(root, 'pr/linked'));
  utimesSync(join(root, 'pr/a'), 1, 1);
  utimesSync(shared, 1, 1);
  age('pr/b', 40);
  const { bytesBefore, bytesAfter, ...rest } = evict({ maxBytes: 0, now: Date.now() + 99 * HOUR });
  assert.deepEqual(fates({ bytesBefore, bytesAfter, ...rest }), { 'pr/a': 'evicted', 'pr/b': 'evicted' });
  assert.ok(bytesAfter >= BIG && bytesAfter < 2 * BIG, String(bytesAfter));
  assert.deepEqual(left(), ['linked']);
  assert.ok(existsSync(outside) && existsSync(shared));
});

test('the command line: sizes, a dry run by default, and wrong arguments', async (t) => {
  assert.deepEqual(['10', '2k', '1.5M', '8g'].map(parseBytes), [10, 2048, 1_572_864, 8 * 1024 ** 3]);
  for (const wrong of ['', '-1', '8gb', 'x']) assert.throws(() => parseBytes(wrong), /not a size/);
  const { root, evict, left } = warm(t, { a: 50 });
  let said = '';
  const cli = (...args: string[]): Promise<number> => {
    said = '';
    const say = (s: string): void => { said += s; };
    return ciMain(['warm-evict', ...args], { repo: root, stdout: say, stderr: say });
  };
  assert.equal(await cli('--root', '.', '--max-bytes', '0'), 0);
  assert.match(said, /^would-evict .*pr\/a/);
  assert.deepEqual(left(), ['a']);
  assert.equal(await cli('--root', '.', '--max-bytes', '0', '--apply', '--json'), 0);
  assert.match(said, /"fate":"evicted"/);
  assert.deepEqual(left(), []);
  assert.equal(await cli('--root', '.'), 2);
  assert.equal(await cli('--root', '.', '--max-bytes', 'lots'), 2);
  assert.equal(await cli('--root', '.', '--max-bytes', '1', '--grace-minutes', 'x'), 1);
  assert.throws(() => evict({ entries: '../*' }), /not a pattern/);
  assert.throws(() => evict({ root: '/' }), /root of the file system/);
});
