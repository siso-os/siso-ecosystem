// The last job of the weekly run is played as it stands in verify.yml, against a GitHub that remembers its issues.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { workflowJobs } from './workflow-and-lint-lock.ts';

const FLOW = readFileSync(new URL('../../.github/workflows/verify.yml', import.meta.url), 'utf8');
const JOB = FLOW.slice(FLOW.indexOf('\n  weekly-red:'));
const MARK = '        run: |\n', TITLE = 'The weekly run is red';
const SCRIPT = JOB.slice(JOB.indexOf(MARK) + MARK.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');

interface Issue { number: number; title: string; state: string; user: string; body: string; comments: string[]; pull_request?: Record<string, string> }
interface Week { issues: Issue[]; calls: string[]; status: number | null; out: string }
/** `gh api`, as far as the job uses it. DOWN is a piece of a path it gives no answer to; ONCE, one it answers the second time. */
const GH = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const a = process.argv.slice(2), dir = process.env.HUB, at = (f) => dir + '/' + f;
const path = a.find((x) => x.startsWith('repos/me/tool/')).slice(14), input = a.includes('--input') ? a[a.indexOf('--input') + 1] : null;
const body = input ? JSON.parse(readFileSync(input, 'utf8')) : null, issues = JSON.parse(readFileSync(at('issues.json'), 'utf8'));
const is = (word) => word && path.includes(word), seen = existsSync(at('calls')) && readFileSync(at('calls'), 'utf8').includes(path);
appendFileSync(at('calls'), path + '\\n');
if (is(process.env.DOWN) || (is(process.env.ONCE) && !seen)) { console.log('{"message":"502"}'); process.exitCode = 1; return; }
const one = issues.find((i) => i.number === Number(/^issues\\/(\\d+)/.exec(path)?.[1]));
if (path.startsWith('issues?')) {
  const q = new URLSearchParams(path.slice(7));
  console.log(JSON.stringify(issues.filter((i) => i.state === q.get('state') && i.user === q.get('creator'))));
} else if (path.startsWith('actions/runs/')) console.log(readFileSync(at('jobs.json'), 'utf8'));
else if (path.startsWith('actions/jobs/')) {
  const log = readFileSync(at('log'), 'utf8');
  if (log.includes('\\u001b') && !a.includes('--allow-escape-sequences')) { console.error('the response contains terminal escape sequences'); process.exit(1); }
  process.stdout.write(log);
}
else if (path === 'issues' && body) issues.push({ number: 100 + issues.length, state: 'open', user: 'github-actions[bot]', comments: [], ...body });
else if (path.endsWith('/comments') && body) one.comments.push(body.body);
else if (a.includes('PATCH') && a.includes('state=closed')) one.state = 'closed';
else { console.error('unexpected: ' + a.join(' ')); process.exit(9); }
writeFileSync(at('issues.json'), JSON.stringify(issues));
`;
const GREEN = { heavy: 'success', cores: 'skipped', tests: 'success', 'judge-seeds': 'success' };
const RED = { ...GREEN, 'judge-seeds': 'failure' };
const LOG = ['\uFEFF2026-12-28T04:20:00.0000000Z installing', '2026-12-28T04:21:00.0000000Z RED JUDGE_SEED=7-3',
  '2026-12-28T04:21:00.0000000Z ``` $(touch pwned) `id` @someone',
  '2026-12-28T04:21:00.0000000Z \u001b[31mhost packages/a.ts\u001b[0m\r@someone', '2026-12-28T04:22:00.0000000Z ##[error]Process completed with exit code 1.',
  '2026-12-28T04:22:01.0000000Z cleaning up'].join('\n');

function repo(t: TestContext, before: Issue[] = [], script = SCRIPT) {
  const dir = makeTmp(t, 'weekly-red'), file = (f: string, text: string, mode = 0o644): void => { writeFileSync(join(dir, f), text, { mode }); };
  file('gh.cjs', GH);
  file('gh', `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'gh.cjs')}" "$@"\n`, 0o755);
  file('sleep', '#!/bin/sh\n', 0o755);
  file('issues.json', JSON.stringify(before));
  return (needs: Record<string, string>, o: { log?: string; down?: string; once?: string } = {}): Week => {
    const results = Object.fromEntries(Object.entries(needs).map(([k, result]) => [k, { result, outputs: {} }]));
    file('log', o.log ?? LOG);
    file('calls', '');
    const jobs = Object.entries(needs).map(([name, conclusion], id) => (
      { id, name, conclusion, status: 'completed', html_url: `https://hub/job/${String(id)}` }));
    file('jobs.json', JSON.stringify({ jobs: [...jobs, { id: 99, name: 'weekly-red', conclusion: null, status: 'in_progress', html_url: '' }] }));
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: {
      PATH: `${dir}:${process.env['PATH'] ?? ''}`, TMPDIR: dir, HUB: dir, DOWN: o.down ?? '', ONCE: o.once ?? '', TITLE, GITHUB_REPOSITORY: 'me/tool',
      GITHUB_SERVER_URL: 'https://hub', GITHUB_RUN_ID: '7', NEEDS: JSON.stringify(results),
    } });
    return { issues: JSON.parse(readFileSync(join(dir, 'issues.json'), 'utf8')) as Issue[], calls: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n'),
      status: r.status, out: r.stdout + r.stderr };
  };
}
const states = (w: Week): [string, number][] => w.issues.map((i) => [i.state, i.comments.length]);
/** Red, red, green, green, red: how many issues there are after each week, open or closed, with how many comments. */
function weeks(t: TestContext, script?: string): [string, number][][] {
  const week = repo(t, [], script);
  return [RED, RED, GREEN, GREEN, RED].map((needs) => states(week(needs)));
}
const RIGHT = [[['open', 0]], [['open', 1]], [['closed', 2]], [['closed', 2]], [['closed', 2], ['open', 0]]];

test('a red week opens one issue, the next writes into it, a green one closes it with a line and a later red opens a new one', (t) => {
  assert.deepEqual(weeks(t), RIGHT);
});

test('PLANTED: no issue for a red, a second one for the second red, and an issue a green leaves open are each seen', (t) => {
  for (const [what, from, to, first] of [
    ['a red without an issue', 'gh api "$repo/issues" --input issue.json --silent', ':', 0],
    ['a second issue', 'if [ -n "$issue" ]; then', 'if false; then', 1],
    ['left open', 'gh api -X PATCH "$repo/issues/$issue" -f state=closed --silent', ':', 2],
  ] as const) {
    assert.ok(SCRIPT.includes(from), what);
    assert.equal(weeks(t, SCRIPT.replace(from, to)).findIndex((w, i) => JSON.stringify(w) !== JSON.stringify(RIGHT[i])), first, what);
  }
});

test('the issue names the run, the job and what it printed; nothing in a log is run, ends the block or calls somebody', (t) => {
  const { issues: [issue], out, status } = repo(t)(RED);
  assert.equal(status, 0, out);
  assert.deepEqual([issue?.title, issue?.body], [TITLE, 'https://hub/me/tool/actions/runs/7\n\nNot green: judge-seeds (failure)\n\n'
    + '### judge-seeds: failure\nhttps://hub/job/3\n\n    RED JUDGE_SEED=7-3\n    ``` $(touch pwned) `id` @someone\n    host packages/a.ts@someone\n']);
  const log = Array.from({ length: 5000 }, (_, i) => `line ${String(i)} ${'x'.repeat(900)}`).join('\n');
  const long = repo(t)({ ...GREEN, heavy: 'cancelled', tests: 'failure' }, { log });
  const body = long.issues[0]?.body ?? '';
  assert.match(body, /Not green: heavy \(cancelled\), tests \(failure\)\n[^]*### heavy: cancelled\n[^]*### tests: failure\n/);
  assert.ok(body.includes('    line 4999 ') && !body.includes('line 4939 ') && body.length < 60_001, 'the last 60 lines of each, within what an issue holds');
});

test('cancelled, skipped and unknown are not green; only `cores` may be skipped', (t) => {
  for (const result of ['cancelled', 'skipped', 'failure', '']) assert.equal(repo(t)({ ...GREEN, tests: result }).issues.length, 1, result);
  assert.deepEqual(repo(t)(GREEN).issues, []);
  assert.equal(repo(t)({ ...GREEN, cores: 'failure' }).issues.length, 1);
});

test('an issue or a pull request of the same name that this job did not open stays as it is', (t) => {
  const other = { title: TITLE, state: 'open', body: '', comments: [] };
  const before = [{ ...other, number: 1, user: 'somebody' }, { ...other, number: 2, user: 'github-actions[bot]', pull_request: {} },
    { ...other, number: 3, user: 'github-actions[bot]', title: 'another' }];
  const week = repo(t, before);
  assert.deepEqual(states(week(GREEN)), [['open', 0], ['open', 0], ['open', 0]]);
  assert.deepEqual(states(week(RED)), [['open', 0], ['open', 0], ['open', 0], ['open', 0]]);
});

test('without the list of issues it opens none and is red; without the jobs or a log the issue still comes', (t) => {
  const blind = repo(t)(RED, { down: 'issues?' });
  assert.deepEqual([blind.status !== 0, blind.issues], [true, []]);
  assert.match(repo(t)(RED, { down: 'actions/runs' }).issues[0]?.body ?? '', /Not green: judge-seeds \(failure\)\n\nGitHub did not say which\.\n$/);
  assert.match(repo(t)(RED, { down: '/logs' }).issues[0]?.body ?? '', /\n {4}its log could not be read\n$/);
  for (const once of ['issues?', 'actions/runs', '/logs']) assert.match(repo(t)(RED, { once }).issues[0]?.body ?? '', /RED JUDGE_SEED=7-3/, once);
});

test('it waits for every job of the weekly run and may write issues, nothing else', () => {
  const needs = /needs: \[([^\]]*)\]/.exec(JOB)?.[1]?.split(', ') ?? [];
  const weekly = workflowJobs(FLOW).filter((j) => {
    const cond = new RegExp(`\\n  ${j.name}:\\n(?: {4}#.*\\n| {4}needs:.*\\n)*(?: {4}if: (.*)\\n)?`).exec(FLOW)?.[1] ?? '';
    return j.name !== 'weekly-red' && (cond.includes("== 'schedule'") || !cond.includes('github.event_name =='));
  }).map((j) => j.name);
  assert.deepEqual(needs.toSorted(), weekly.toSorted());
  assert.ok(weekly.includes('heavy') && weekly.includes('judge-seeds'));
  assert.deepEqual([...JOB.matchAll(/^ {6}([\w-]+): (read|write)/gm)].map((m) => `${m[1] ?? ''} ${m[2] ?? ''}`), ['actions read', 'issues write']);
  assert.doesNotMatch(SCRIPT, /\$\{\{/, 'what GitHub fills in goes through the environment, never into the script');
  assert.doesNotMatch(JOB, /uses:/);
});
