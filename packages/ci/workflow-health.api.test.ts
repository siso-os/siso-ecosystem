// The judgement is played on made-up workflows, the reading of GitHub against a made-up GitHub, and the issue as workflow-health.yml writes it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';
import { faultsOf, triggersOf, workflowHealth, type Flow, type Run } from './workflow-health.api.ts';

const DAY = 86_400_000, NOW = Date.parse('2026-12-30T12:00:00Z'), ago = (days: number): number => NOW - days * DAY;
const run = (end: string, days: number, event = 'schedule'): Run => ({ event, end, at: ago(days), noMachine: false });
const NIGHTLY: Flow = {
  file: 'a.yml', state: 'active', triggers: { events: ['schedule'], crons: ['17 4 * * *'] }, landed: ago(30), touched: ago(30), total: 9,
  recent: [], pushes: [], clock: [run('success', 1)], pass: ago(1), clockPass: ago(1),
};
const ON_PR: Flow = { ...NIGHTLY, triggers: { events: ['pull_request'], crons: [] }, clock: [], clockPass: 0 };
const faults = (f: Partial<Flow>, base = NIGHTLY): readonly string[] => faultsOf({ ...base, ...f }, NOW);

test('what starts a workflow is read from each way of writing `on:`', () => {
  const events = (text: string): readonly string[] | undefined => triggersOf(text)?.events;
  assert.deepEqual(events('name: a\non: push\njobs:\n'), ['push']);
  assert.deepEqual(events("'on': [push, pull_request] # both\n"), ['push', 'pull_request']);
  assert.deepEqual(events('on:\n  - push\n  - release\njobs:\n'), ['push', 'release']);
  const both = "on:\n  # why\n  push:\n    branches: [main]\n  schedule:\n    - cron: '1 2 * * *' # night\n    - cron: \"3 4 * * 1\"\n\njobs:\n  cron:\n";
  assert.deepEqual(triggersOf(both), { events: ['push', 'schedule'], crons: ['1 2 * * *', '3 4 * * 1'] });
  assert.deepEqual(triggersOf("on:\n  schedule: [{ cron: '37 6 * * *' }]\n"), { events: ['schedule'], crons: ['37 6 * * *'] });
  assert.deepEqual(['name: a\n', 'on: { push: {} }\n', 'on:\n  schedule:\n    - every day\n'].map(triggersOf), [null, null, null]);
});

test('a scheduled workflow: green is no fault; red, late, never started and switched off are', () => {
  assert.deepEqual(faults({}), []);
  assert.deepEqual(faults({ clock: [run('failure', 0), run('success', 1)] }), ['its last scheduled run did not pass; the last that did: 2026-12-29']);
  assert.deepEqual(faults({ clock: [run('cancelled', 0)], clockPass: 0 }), ['its last scheduled run did not pass; the last that did: none ever']);
  assert.deepEqual(faults({ clock: [run('success', 8)], clockPass: ago(8) }), ['its schedule has not started it since 2026-12-22']);
  assert.deepEqual(faults({ clock: [], clockPass: 0, touched: ago(3) }), ['its schedule never started it; the file last changed on 2026-12-27']);
  assert.deepEqual(faults({ clock: [], clockPass: 0, touched: ago(1.9) }), [], 'GitHub starts a new schedule up to a day late');
  assert.deepEqual(faults({ state: 'disabled_inactivity' }), ['GitHub switched it off (disabled_inactivity); its last green run: 2026-12-29']);
  assert.deepEqual(faults({ state: 'disabled_manually', clock: [run('failure', 0)] }), []);
});

test('a weekly, monthly or yearly schedule is late only by its own measure', () => {
  const quiet = (cron: string, days: number): number =>
    faults({ triggers: { events: ['schedule'], crons: [cron] }, clock: [run('success', days)], clockPass: ago(days) }).length;
  assert.deepEqual([quiet('0 4 * * 1', 8), quiet('0 4 * * 1', 10)], [0, 1]);
  assert.deepEqual([quiet('0 4 1 * *', 32), quiet('0 4 1 * *', 34)], [0, 1]);
  assert.deepEqual([quiet('0 4 1 6 *', 300), quiet('0 4 1 6 *', 369)], [0, 1]);
});

test('a scheduled run that GitHub gave no machine is no fault of the workflow, until a week has gone by without a green one', () => {
  const unlucky = { ...run('failure', 0), noMachine: true };
  assert.deepEqual(faults({ clock: [unlucky, run('success', 1)] }), []);
  assert.deepEqual(faults({ clock: [unlucky], clockPass: ago(8) }),
    ['no scheduled run has passed in 7 days, for want of a machine; the last that did: 2026-12-22']);
  assert.deepEqual(faults({ clock: [unlucky, run('failure', 1)], clockPass: ago(2) }), ['its last scheduled run did not pass; the last that did: 2026-12-28'],
    'the red run before it still stands');
});

test('a workflow of three days cannot have gone seven without a machine', () => {
  const unlucky = { clock: [{ ...run('failure', 0), noMachine: true }], clockPass: 0 };
  assert.deepEqual([faults({ ...unlucky, landed: ago(3) }).length, faults({ ...unlucky, landed: ago(8) }).length], [0, 1]);
});

test('one that never ran is a fault 48 hours after it landed, unless it is only started by hand or by another', () => {
  const never = { total: 0, pass: 0 };
  assert.deepEqual(faults({ ...never, landed: ago(2.1) }, ON_PR), ['it never ran since it landed on 2026-12-28']);
  assert.deepEqual(faults({ ...never, landed: ago(1.9) }, ON_PR), []);
  assert.deepEqual(faults({ ...never, triggers: { events: ['workflow_call', 'workflow_dispatch'], crons: [] } }), []);
  assert.deepEqual(faults({ triggers: null }), ['its `on:` could not be read, so nothing was checked']);
});

test('three red pushes in a row, or a week of runs and none green, are faults; no run at all this week is none', () => {
  const push = (...ends: string[]): Partial<Flow> => ({ pushes: ends.map((e, i) => run(e, i / 10, 'push')) });
  assert.deepEqual(faults(push('failure', 'timed_out', 'failure', 'success'), ON_PR), ['the last 3 pushes to the default branch are all red']);
  assert.deepEqual([faults(push('failure', 'failure', 'success'), ON_PR), faults(push('failure', 'failure'), ON_PR)], [[], []]);
  const red = { recent: [run('failure', 1, 'pull_request')], pass: ago(9) };
  assert.deepEqual(faults(red, ON_PR), ['no run of it has passed in 7 days; the last that did: 2026-12-21']);
  assert.deepEqual(faults({ ...red, pass: ago(6) }, ON_PR), []);
  assert.deepEqual(faults({ recent: [run('failure', 8, 'pull_request')], pass: ago(9) }, ON_PR), []);
});

const FILES = {
  'called.yml': 'on:\n  workflow_call:\n', 'night.yml': "on:\n  push:\n  schedule:\n    - cron: '1 2 * * *'\n",
  'mac.yml': "on:\n  schedule:\n    - cron: '1 2 * * *'\n", 'new.yml': 'on: release\n',
};
const raw = (conclusion: string, days: number, event: string, id = 1): Record<string, unknown> =>
  ({ id, event, conclusion, head_branch: 'main', created_at: new Date(ago(days)).toISOString() });
function hub(t: TestContext, down = '-') {
  const dir = makeTmp(t, 'workflow-health'), asked: string[] = [];
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  for (const [f, text] of Object.entries(FILES)) writeFileSync(join(dir, '.github/workflows', f), text);
  const known = ['gone.yml', ...Object.keys(FILES)].map((f) => ({ path: `.github/workflows/${f}`, state: 'active' }));
  const runs = (file: string, q: URLSearchParams): Record<string, unknown>[] => {
    if (file === 'new.yml') return [];
    if (q.get('event') === 'push') return [raw('failure', 0, 'push'), raw('cancelled', 0, 'push'), raw('failure', 1, 'push'), raw('failure', 2, 'push')];
    if (q.get('status') === 'success') return [raw('success', 1, 'schedule')];
    return [raw('skipped', 0, 'schedule'), raw('failure', 0, 'schedule', file === 'mac.yml' ? 7 : 8), raw('success', 1, 'schedule')];
  };
  const ask = async (path: string): Promise<string | null> => {
    asked.push(path);
    if (path.includes(down)) return null;
    const [where = '', query] = path.split('?'), q = new URLSearchParams(query), file = /workflows\/([^/]+)\/runs/.exec(where)?.[1];
    if (where === 'actions/workflows') {
      const page = Number(q.get('page')); // two pages
      return JSON.stringify({ total_count: known.length, workflows: known.slice((page - 1) * 3, page * 3) });
    }
    if (where === 'commits') return JSON.stringify([{ commit: { committer: { date: new Date(ago(3)).toISOString() } } }]);
    if (file !== undefined) return JSON.stringify({ total_count: runs(file, q).length, workflow_runs: runs(file, q) });
    const idle = { conclusion: 'cancelled', runner_id: 0 }, ok = { conclusion: 'success', runner_id: 4 };
    if (where === 'actions/runs/7/jobs') return JSON.stringify({ total_count: 2, jobs: [ok, idle] });
    if (where === 'actions/runs/8/jobs') return JSON.stringify({ total_count: 2, jobs: [idle, { conclusion: 'failure', runner_id: 5 }] });
    throw new Error(path);
  };
  return { dir, ask, asked };
}

test('it reads every file of the checkout and nothing of a workflow that is only on another branch', async (t) => {
  const { dir, ask, asked } = hub(t);
  assert.deepEqual(await workflowHealth(dir, 'main', NOW, ask), { looked: 4, faults: [
    '`new.yml`: it never ran since it landed on 2026-12-27',
    '`night.yml`: its last scheduled run did not pass; the last that did: 2026-12-29',
    '`night.yml`: the last 3 pushes to the default branch are all red',
  ] });
  assert.ok(!asked.some((p) => p.includes('gone.yml') || p.includes('called.yml')), 'no question is spent on those');
  const { faults: left } = await workflowHealth(dir, 'main', NOW, ask, ['night.yml', 'new.yml', 'typo.yml']);
  assert.deepEqual(left, ['`typo.yml` is excepted and does not exist']);
});

test('GitHub without an answer is never "healthy": it throws, whatever it was asked', async (t) => {
  for (const down of ['actions/workflows?', 'commits', 'event=push', 'status=success', 'event=schedule', 'actions/runs/8']) {
    const { dir, ask } = hub(t, down);
    await assert.rejects(workflowHealth(dir, 'main', NOW, ask), /gives no answer/, down);
  }
});

const FLOW = readFileSync(new URL('../../.github/workflows/workflow-health.yml', import.meta.url), 'utf8');
const TELL = FLOW.slice(FLOW.indexOf('\n  tell:')), MARK = '        run: |\n', TITLE = 'Workflows that are red or have gone quiet';
const SCRIPT = TELL.slice(TELL.indexOf(MARK) + MARK.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
interface Issue { number: number; title: string; state: string; body: string; comments: string[]; pull_request?: Record<string, string> }
const GH = `
const { readFileSync, writeFileSync } = require('node:fs');
const a = process.argv.slice(2), at = process.env.HUB + '/issues.json', issues = JSON.parse(readFileSync(at, 'utf8'));
const path = a.find((x) => x.startsWith('repos/me/tool/')).slice(14), one = issues.find((i) => i.number === Number(path.split('/')[1]));
const body = a.includes('--input') ? JSON.parse(readFileSync(a[a.indexOf('--input') + 1], 'utf8')) : null;
if (path === 'issues?state=open&creator=github-actions%5Bbot%5D&per_page=100') console.log(JSON.stringify(issues.filter((i) => i.state === 'open')));
else if (path === 'issues' && body) issues.push({ number: 100 + issues.length, state: 'open', comments: [], ...body });
else if (path.endsWith('/comments') && body) one.comments.push(body.body);
else if (a.includes('PATCH') && body) Object.assign(one, body);
else if (a.includes('PATCH') && a.includes('state=closed')) one.state = 'closed';
else { console.error('unexpected: ' + a.join(' ')); process.exit(9); }
writeFileSync(at, JSON.stringify(issues));
`;
function teller(t: TestContext, before: Issue[] = []) {
  const dir = makeTmp(t, 'workflow-health-tell');
  writeFileSync(join(dir, 'gh.cjs'), GH);
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'gh.cjs')}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'issues.json'), JSON.stringify(before));
  return (code: string, ...lines: string[]): Issue[] => {
    const r = spawnSync('bash', ['-e', '-c', SCRIPT], { cwd: dir, encoding: 'utf8', env: {
      PATH: `${dir}:${process.env['PATH'] ?? ''}`, TMPDIR: dir, HUB: dir, TITLE, CODE: code, FAULTS: lines.map((l) => `- ${l}\n`).join(''),
      GITHUB_REPOSITORY: 'me/tool', GITHUB_SERVER_URL: 'https://hub', GITHUB_RUN_ID: '7',
    } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(readFileSync(join(dir, 'issues.json'), 'utf8')) as Issue[];
  };
}
const LINK = 'https://hub/me/tool/actions/runs/7';

test('one issue holds what is wrong now; only a new fault writes a comment, and a day without any closes it', (t) => {
  const tell = teller(t), seen = (): [string, string, number] => { const i = all.at(-1); return [i?.state ?? '', i?.body ?? '', i?.comments.length ?? 0]; };
  let all = tell('0');
  assert.deepEqual(all, []);
  all = tell('1', '`a.yml`: red $(touch pwned) "x"');
  assert.deepEqual(seen(), ['open', `- \`a.yml\`: red $(touch pwned) "x"\n\nLast look: ${LINK}`, 0]);
  all = tell('1', '`a.yml`: red $(touch pwned) "x"');
  assert.equal(all.at(-1)?.comments.length, 0, 'the same fault the next day mails nobody');
  all = tell('1', '`a.yml`: red $(touch pwned) "x"', '`b.yml`: quiet');
  assert.deepEqual(all.at(-1)?.comments, ['New:\n\n- `b.yml`: quiet\n']);
  all = tell('1', '`b.yml`: quiet');
  assert.deepEqual(seen(), ['open', `- \`b.yml\`: quiet\n\nLast look: ${LINK}`, 1]);
  all = tell('0');
  assert.deepEqual([all.length, all[0]?.state, all[0]?.comments.at(-1)], [1, 'closed', `None is left: ${LINK}`]);
  assert.deepEqual(tell('1', '`a.yml`: red').map((i) => i.state), ['closed', 'open']);
});

test('PLANTED: a look that did not come to its end closes nothing and says so', (t) => {
  const open = { number: 5, title: TITLE, state: 'open', body: '- `a.yml`: red', comments: [] };
  for (const code of ['2', '', '137']) {
    const [issue] = teller(t, [open])(code);
    assert.deepEqual([issue?.state, issue?.body.split('\n')[0], issue?.comments.length],
      ['open', '- `workflow-health` itself could not look, so nothing here is known to be healthy', 1], code);
  }
});

test('an issue of another name and a pull request of this one stay as they are', (t) => {
  const other = { state: 'open', body: '', comments: [] };
  const before = [{ ...other, number: 1, title: 'another' }, { ...other, number: 2, title: TITLE, pull_request: {} }];
  assert.deepEqual(teller(t, before)('0'), before);
  assert.deepEqual(teller(t, before)('1', 'x').slice(0, 2), before);
});

test('a look that found a fault is green, or the next one would name this workflow too, for ever; one that could not look is red', (t) => {
  const dir = makeTmp(t, 'workflow-health-look'), look = FLOW.slice(FLOW.indexOf('- id: look'), FLOW.indexOf('\n  # This job holds'));
  const script = look.slice(look.indexOf(MARK) + MARK.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
  writeFileSync(join(dir, 'node'), `#!/bin/sh\n[ "$1" = -p ] && echo end-of-it && exit 0\necho "- fault"\nexit "$SAYS"\n`, { mode: 0o755 });
  const exits = ['0', '1', '2', '137'].map((SAYS) => {
    const out = join(dir, `out-${SAYS}`), env = { PATH: `${dir}:${process.env['PATH'] ?? ''}`, SAYS, RUNNER_TEMP: dir, BRANCH: 'main', EXCEPT: '' };
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(dir, 's') } });
    assert.equal(readFileSync(out, 'utf8'), `code=${SAYS}\nfaults<<end-of-it\n- fault\n\nend-of-it\n`, r.stderr);
    return r.status;
  });
  assert.deepEqual(exits, [0, 0, 2, 137]);
});

test('the job that may write issues checks nothing out and gets nothing pasted into its script', () => {
  assert.doesNotMatch(TELL, /uses:/);
  assert.doesNotMatch(SCRIPT, /\$\{\{/);
  assert.deepEqual([...TELL.matchAll(/^ {6}([\w-]+): (read|write)/gm)].map((m) => m[0].trim()), ['issues: write']);
  assert.match(TELL, /needs: \[look\]\n {4}if: always\(\)/, 'or it would be skipped on just the red look');
});
