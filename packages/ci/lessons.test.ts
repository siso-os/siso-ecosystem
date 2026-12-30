import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ciMain } from './cli.ts';
import { lessonsMain, readGitHub, type Lesson, type Read } from './lessons.ts';

interface FakeRun {
  id: number; name?: string; branch?: string; event?: string; sha?: string; attempt?: number; ok?: boolean; at?: string;
  job?: 'log' | 'died' | 'unstarted' | 'cancelled'; log?: string | Error;
  /** The log of a second job in the same run, red as well. */
  other?: string;
  /** The second job started only once the first had ended. */
  after?: boolean;
}
interface FakeStep { readonly name: string; readonly conclusion: string | null }
const NOW = new Date('2026-05-03T12:00:00Z');
const at = (hour: number): string => new Date(Date.UTC(2026, 4, 3, hour)).toISOString();
const vitest = (...names: string[]): string => names.flatMap(name => [` FAIL  |web| ${name}`, 'AssertionError: expected 1 to be 2'])
  .map(line => `2026-05-03T01:00:00.000Z ${line}`).join('\n');

/** GitHub with these runs in it, and every path that was asked for. */
function gitHub(repos: Record<string, FakeRun[]>) {
  const asked: string[] = [];
  const read: Read = (path) => {
    asked.push(path);
    const [, owner = '', name = '', , kind = '', id = ''] = path.split(/[/?]/), runs = repos[`${owner}/${name}`];
    if (!runs) return Promise.reject(new Error(`no repository ${owner}/${name}`));
    if (!kind) return Promise.resolve(JSON.stringify({ default_branch: 'main' }));
    if (kind === 'jobs') {
      const run = runs.find(one => String(one.id) === id || String(one.id + 1000) === id), log = run && String(run.id) !== id ? run.other : run?.log;
      return log instanceof Error ? Promise.reject(log) : Promise.resolve(log ?? '');
    }
    if (id && !id.includes('=')) {
      const run = runs.find(one => String(one.id) === id), job = run?.job ?? 'log';
      const failed = (jobId: number, called: string, from: number, to: number, steps: readonly FakeStep[], conclusion = 'failure') =>
        ({ id: jobId, name: called, conclusion, started_at: at(from), completed_at: at(to), steps });
      const tests = { name: 'Run tests', conclusion: job === 'died' ? null : 'failure' };
      const steps = job === 'unstarted' || job === 'cancelled' ? [] : [{ name: 'Set up', conclusion: 'success' }, tests];
      const other = failed(Number(id) + 1000, 'other', run?.after ? 2 : 1, 3, [{ name: 'Run tests', conclusion: 'failure' }]);
      return Promise.resolve(JSON.stringify({ jobs: [failed(Number(id), 'suite', 1, 2, steps, job === 'cancelled' ? 'cancelled' : 'failure'),
        { id: 1, name: 'lint', conclusion: 'success', steps: [] }, ...(run?.other ? [other] : [])] }));
    }
    const status = /status=(\w+)/.exec(path)?.[1], page = Number(/&page=(\d+)/.exec(path)?.[1]);
    const rows = runs.map(run => ({ id: run.id, name: run.name ?? 'full', head_branch: run.branch ?? 'main', event: run.event ?? 'push',
      head_sha: run.sha ?? `sha${String(run.id)}`, run_attempt: run.attempt ?? 1, conclusion: run.ok ? 'success' : 'failure',
      created_at: run.at ?? at(run.id) })).filter(run => run.conclusion === status);
    return Promise.resolve(JSON.stringify({ total_count: rows.length, workflow_runs: rows.slice((page - 1) * 100, page * 100) }));
  };
  return { read, asked };
}

const newLedger = (): string => join(mkdtempSync(join(tmpdir(), 'lessons-')), 'ledger.json');
async function ask(ledger: string, read: Read, ...args: string[]) {
  let said = '';
  const code = await lessonsMain(['--ledger', ledger, '--json', ...args], '/', (s) => { said += s; }, read, NOW);
  return { code, found: (JSON.parse(said) as { lessons: Lesson[] }).lessons };
}

test('the same tests red on main in every run are one lesson, with the commit that broke them', async () => {
  const both = vitest('a.test.ts > one', 'a.test.ts > two');
  const hub = gitHub({ 'us/app': [{ id: 1, ok: true }, { id: 2, log: both }, { id: 3, job: 'died' }, { id: 4, log: both },
    { id: 5, log: vitest('a.test.ts > one', 'a.test.ts > two', 'b.test.ts > new today') }] });
  const { code, found } = await ask(newLedger(), hub.read, '--repos', 'us/app', '--fail-on', 'standing');
  assert.equal(code, 1);
  const { keys, ...lesson } = found[0] ?? { keys: [] };
  assert.equal(keys.length, 2);
  // The run whose machine died is no evidence, and a failure seen once is not a lesson yet.
  assert.deepEqual(lesson, { why: 'standing', repos: ['us/app'], workflow: 'full', runs: 3, since: at(2), last: at(5), firstBad: 'sha2', lastGood: 'sha1',
    names: ['a.test.ts > one', 'a.test.ts > two'] });
  assert.equal(found.length, 1);
});

test('a red run that cannot say whether the test failed neither ends the streak nor counts in it', async () => {
  const log = vitest('a.test.ts > one'), gone = new Error('Command failed: gh api\ngh: HTTP 404'), other = vitest('b.test.ts > else');
  const streak = async (...runs: FakeRun[]) => {
    const hub = gitHub({ 'us/app': [{ id: 1, ok: true }, { id: 2, log }, { id: 3, log }, ...runs] });
    return (await ask(newLedger(), hub.read, '--repos', 'us/app')).found.filter(one => one.why === 'standing')
      .map(one => [one.names, one.runs, one.firstBad, one.last]);
  };
  const still = [[['a.test.ts > one'], 2, 'sha2', at(3)]];
  assert.deepEqual(await streak({ id: 4, log: gone }), still, 'GitHub lost the log');
  assert.deepEqual(await streak({ id: 4, job: 'cancelled', other }), still, 'its job was cancelled while another failed');
  assert.deepEqual(await streak({ id: 4, job: 'died', other }), still, 'its machine died while another job failed');
  assert.deepEqual(await streak({ id: 4, log: gone }, { id: 5, branch: 'work', log: other, other: log }), still, 'another job names the same test on a branch');
  assert.deepEqual(await streak({ id: 4, log: other }), [], 'its job ran and named another test');
  assert.deepEqual(await streak({ id: 4, log: gone }, { id: 5, ok: true }), [], 'a green run');
});

test('a run whose log could not be fetched this time is not kept, so it is read again', async () => {
  const ledger = newLedger(), log = vitest('a.test.ts > one'), runs: FakeRun[] = [{ id: 1, log }, { id: 2, log: new Error('gh: HTTP 502') }];
  const first = await ask(ledger, gitHub({ 'us/app': runs }).read, '--repos', 'us/app');
  assert.deepEqual([first.code, first.found], [2, []]);
  runs[1] = { id: 2, log };
  assert.equal((await ask(ledger, gitHub({ 'us/app': runs }).read, '--repos', 'us/app')).found[0]?.runs, 2);
});

test('one call reads only so many red runs: the newest first, the rest next time, and none twice', async () => {
  const ledger = newLedger(), log = vitest('a.test.ts > one'), hub = gitHub({ 'us/app': [1, 2, 3, 4].map(id => ({ id, log })) });
  const call = async () => {
    let said = '';
    const code = await lessonsMain(['--ledger', ledger, '--repos', 'us/app', '--max-runs', '2'], '/', (s) => { said += s; }, hub.read, NOW);
    return { code, said };
  };
  // Five reads name the runs, and each red run costs two more.
  const first = await call();
  assert.equal(first.code, 2);
  assert.equal(hub.asked.length, 9);
  assert.match(first.said, /2 runs, since 2026-05-03T03:00Z, last 2026-05-03T04:00Z/);
  assert.match(first.said, /us\/app: 2 red runs left for the next call/);
  const second = await call();
  assert.deepEqual([second.code, /4 runs, since 2026-05-03T01:00Z/.test(second.said)], [0, true]);
  const logs = hub.asked.filter(path => path.includes('/jobs/')).map(path => Number(path.split('/').at(-2)));
  assert.deepEqual(logs.toSorted((a, b) => a - b), [1, 2, 3, 4]);
});

test('the first answer that GitHub has had enough ends the call, and is told as it is', async () => {
  const asked: string[] = [];
  const spent: Read = (path) => {
    asked.push(path);
    return Promise.reject(new Error(`Command failed: gh api ${path}\ngh: API rate limit exceeded for user ID 1. Ask with ID 7F:22 (HTTP 403)\n`));
  };
  let said = '';
  assert.equal(await lessonsMain(['--ledger', newLedger(), '--repos', 'us/app,us/site'], '/', (s) => { said += s; }, spent, NOW), 2);
  assert.deepEqual(asked, ['repos/us/app']);
  assert.match(said, /could not read us\/app: gh: API rate limit exceeded/);
  assert.match(said, /could not read us\/site: left for the next call/);
});

test('a green run on main ends it, and red pull requests never start it', async () => {
  const log = vitest('a.test.ts > one');
  const mended = gitHub({ 'us/app': [{ id: 1, log }, { id: 2, log }, { id: 3, ok: true }, { id: 4, log, branch: 'work' },
    { id: 5, log, event: 'pull_request' }] });
  assert.deepEqual(await ask(newLedger(), mended.read, '--repos', 'us/app', '--fail-on', 'standing'), { code: 0, found: [] });
});

test('one cause in two repositories is shared, whatever their tests are called', async () => {
  const why = (name: string, path: string) => `not ok 1 - ${name}\n  ---\n  error: 'the browser in ${path} closed before the page was ready'\n  ...`;
  const hub = gitHub({ 'us/app': [{ id: 1, branch: 'a', log: why('checkout', '/opt/one/chrome') }],
    'them/site': [{ id: 2, branch: 'b', log: why('login', '/srv/two/chrome') }],
    'them/other': [{ id: 3, branch: 'c', log: 'not ok 1 - login page\n  ---\n  error: "the price list has no currency for this country"\n  ...' }] });
  const { found } = await ask(newLedger(), hub.read, '--repos', 'us/app,them/site,them/other');
  assert.deepEqual(found.map(one => [one.why, one.repos, one.names]), [['shared', ['them/site', 'us/app'], ['checkout', 'login']]]);
});

test('a failure that hits one change after another is common, and the job that only repeats it is not', async () => {
  // Two tests that fail in exactly the same runs are one lesson.
  const log = vitest('a.test.ts > one', 'a.test.ts > two'), gate = { other: "FAIL gate: suite is 'failure'", after: true };
  const hit = (...branches: string[]) => gitHub({ 'us/app': branches.map((branch, id) => ({ id: id + 1, branch, log, ...gate })) });
  const hub = hit('x', 'x', 'gh-readonly-queue/main/pr-7-abc', 'gh-readonly-queue/main/pr-7-def');
  assert.deepEqual((await ask(newLedger(), hub.read, '--repos', 'us/app')).found, [], 'two changes, one of them tried twice');
  const { found } = await ask(newLedger(), hit('x', 'gh-readonly-queue/main/pr-7-abc', 'z').read, '--repos', 'us/app');
  assert.deepEqual(found.map(one => [one.why, one.names, one.runs, one.changes]), [['common', ['a.test.ts > one', 'a.test.ts > two'], 3, 3]]);
});

test('a pass on a retry names what failed before it, and a dead machine is not a flaky test', async () => {
  const hub = gitHub({ 'us/app': [{ id: 1, branch: 'work', attempt: 2, ok: true, log: vitest('slow.test.ts > waits', 'slow.test.ts > walks') },
    { id: 2, branch: 'work', attempt: 2, ok: true, job: 'unstarted' }, { id: 3, branch: 'work', job: 'unstarted' }] });
  const { found } = await ask(newLedger(), hub.read, '--repos', 'us/app');
  assert.deepEqual(found.map(one => [one.why, one.names, one.runs]), [['flaky', ['slow.test.ts > waits', 'slow.test.ts > walks'], 1],
    ['machine', ['suite: never started'], 2]]);
  assert.ok(hub.asked.includes('repos/us/app/actions/runs/1/attempts/1/jobs?per_page=100'));
});

test('a red run with no failed job names the job that was cancelled, and it is not the code', async () => {
  const log = vitest('a.test.ts > one');
  const hub = gitHub({ 'us/app': [{ id: 1, log }, { id: 2, log }, { id: 3, job: 'cancelled' }, { id: 4, branch: 'work', job: 'cancelled' }] });
  const { found } = await ask(newLedger(), hub.read, '--repos', 'us/app');
  assert.deepEqual(found.map(one => [one.why, one.names, one.runs]),
    [['standing', ['a.test.ts > one'], 2], ['machine', ['suite: cancelled before it finished'], 2]]);
});

test('a guarded failure is quiet until it comes back', async () => {
  const ledger = newLedger(), log = vitest('a.test.ts > one'), runs: FakeRun[] = [{ id: 1, branch: 'x', log }, { id: 2, branch: 'y', log }];
  const repos = { 'us/app': runs, 'them/site': [{ id: 3, branch: 'z', log }] };
  const first = await ask(ledger, gitHub(repos).read, '--repos', 'us/app,them/site');
  const key = first.found[0]?.keys[0] ?? '';
  assert.equal(first.found[0]?.why, 'shared');
  assert.deepEqual((await ask(ledger, gitHub({}).read, '--guard', key, '--by', 'rule no-one')).found, []);
  runs.push({ id: 4, branch: 'x', log, at: '2026-05-03T13:00:00.000Z' });
  const back = await ask(ledger, gitHub(repos).read, '--repos', 'us/app,them/site', '--fail-on', 'came-back');
  assert.equal(back.code, 1);
  assert.deepEqual(back.found.map(one => [one.why, one.repos, one.runs, one.guard]), [['came-back', ['us/app'], 1, 'rule no-one']]);
});

test('a run is read once, a private log never, and the ledger is for its owner alone', async () => {
  const ledger = newLedger(), hub = gitHub({ 'us/app': [{ id: 1, log: vitest('a.test.ts > one') }],
    'law/shop': [{ id: 2, log: 'not ok 1 - words from a private record' }] });
  await ask(ledger, hub.read, '--repos', 'us/app', '--no-logs', 'law/shop');
  const logs = () => hub.asked.filter(path => path.includes('/jobs/'));
  assert.deepEqual(logs(), ['repos/us/app/actions/jobs/1/logs']);
  const kept = readFileSync(ledger, 'utf8');
  assert.match(kept, /suite \/ Run tests/);
  assert.doesNotMatch(kept, /private record/);
  assert.equal(statSync(ledger).mode & 0o777, 0o600);
  const before = hub.asked.length;
  await ask(ledger, hub.read, '--repos', 'us/app', '--no-logs', 'law/shop');
  assert.ok(hub.asked.slice(before).every(path => !path.includes('/attempts/') && !path.includes('/jobs/')));
});

test('a wrong call and a broken ledger stop, and leave the ledger as it was', async () => {
  const ledger = newLedger(), hub = gitHub({});
  assert.equal(await lessonsMain([], '/', () => undefined, hub.read, NOW), 2);
  for (const args of [['--repos', 'nonsense'], ['--guard', 'k'], ['--fail-on', 'sometimes'], ['--days', '0'], ['--max-runs', '1.5']]) {
    assert.equal(await lessonsMain(['--ledger', ledger, ...args], '/', () => undefined, hub.read, NOW), 2, args.join(' '));
  }
  writeFileSync(ledger, '{"schema":"something else"}');
  await assert.rejects(ask(ledger, hub.read), /is not a siso\.ci-lessons\/1 ledger/);
  assert.equal(readFileSync(ledger, 'utf8'), '{"schema":"something else"}');
});

test('a repository that cannot be read is an error, and the others are still answered and kept', async () => {
  const ledger = newLedger(), log = vitest('a.test.ts > one'), hub = gitHub({ 'us/app': [{ id: 1, log }, { id: 2, log }] });
  let said = '';
  assert.equal(await lessonsMain(['--ledger', ledger, '--repos', 'us/gone,us/app'], '/', (s) => { said += s; }, hub.read, NOW), 2);
  assert.match(said, /us\/app · full: 1 failing, 2 runs, since 2026-05-03T01:00Z, last 2026-05-03T02:00Z/);
  assert.match(said, /could not read us\/gone: no repository us\/gone/);
  assert.match(readFileSync(ledger, 'utf8'), /us\/app/);
});

test('logs are asked for in the way gh prints them, and an older gh still answers', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'gh-')), path = process.env['PATH'];
  const gh = (body: string) => { writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, 'gh'), 0o755); };
  process.env['PATH'] = `${bin}:${path ?? ''}`;
  try {
    gh('echo "$@"');
    assert.equal(await readGitHub('repos/us/app/actions/jobs/1/logs'), 'api --allow-escape-sequences repos/us/app/actions/jobs/1/logs\n');
    assert.equal(await readGitHub('repos/us/app'), 'api repos/us/app\n');
    gh('case "$2" in --*) echo "unknown flag: $2" >&2; exit 1;; esac; echo "$@"');
    assert.equal(await readGitHub('repos/us/app/actions/jobs/1/logs'), 'api repos/us/app/actions/jobs/1/logs\n');
    gh('echo "HTTP 404" >&2; exit 1');
    await assert.rejects(readGitHub('repos/us/app/actions/jobs/1/logs'), /404/);
  } finally { process.env['PATH'] = path; }
});

test('siso ci lessons is a command', async () => {
  let said = '';
  assert.equal(await ciMain(['lessons', '--help'], { stdout: (s) => { said += s; } }), 0);
  assert.match(said, /--fail-on standing,came-back/);
});
