import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { mayReuse, paperName, provenBy } from './same-tree.ts';

const T = 'a'.repeat(40), REPO = 'o/r', NAME = { full_name: REPO };
const run = { repository: NAME, head_repository: NAME, path: '.github/workflows/verify.yml', event: 'pull_request', status: 'in_progress' };
const paper = { name: paperName(T), expired: false, workflow_run: { id: 7 } };
const verdict = (conclusion: string | null) => ({ jobs: [{ name: 'fast', conclusion: 'failure' }, { name: 'certified', conclusion }] });
const answer = (papers: unknown, of: unknown, jobs: unknown, path: string) => (path.includes('/artifacts?') ? papers : path.includes('/jobs?') ? jobs : of);
const answers = (papers: unknown, of: unknown, jobs: unknown) => (path: string) => Promise.resolve(answer(papers, of, jobs, path));
const ask = (papers: unknown, of: unknown = run, jobs: unknown = verdict('success')) => provenBy(T, REPO, answers(papers, of, jobs));

test('exactly these files, with a green verdict in our own pull request or queue, are proven, also when that run has not closed yet', async () => {
  assert.deepEqual(await ask({ artifacts: [paper] }), { run: '7', why: 'run 7 was green on exactly these files' });
  assert.equal((await ask({ artifacts: [paper] }, { ...run, event: 'merge_group' })).run, '7');
});

test('any doubt about the run means everything runs, and says why', async () => {
  const one = { artifacts: [paper] };
  const doubts: readonly (readonly [string, RegExp, unknown, unknown?, unknown?])[] = [
    ['no paper', /nothing was green/, { artifacts: [] }],
    ['the answer has no list', /nothing was green/, { message: 'Bad credentials' }],
    ['a paper for other files', /nothing was green/, { artifacts: [{ ...paper, name: paperName('b'.repeat(40)) }] }],
    ['a paper that has expired', /nothing was green/, { artifacts: [{ ...paper, expired: true }] }],
    ['a paper of no run', /nothing was green/, { artifacts: [{ ...paper, workflow_run: null }] }],
    ['a fork', /came from another repo/, one, { ...run, head_repository: { full_name: 'stranger/r' } }],
    ['another repo', /came from another repo/, one, { ...run, repository: { full_name: 'stranger/r' } }],
    ['another workflow', /was of .*mine\.yml/, one, { ...run, path: '.github/workflows/mine.yml' }],
    ['a run by hand', /was a workflow_dispatch/, one, { ...run, event: 'workflow_dispatch' }],
    ['a run nobody can read', /cannot be read/, one, null],
    ['a red verdict', /verdict is failure/, one, run, verdict('failure')],
    ['a skipped verdict', /verdict is skipped/, one, run, verdict('skipped')],
    ['no verdict yet', /not there yet/, one, run, verdict(null)],
    ['no such job', /not there yet/, one, run, { jobs: [{ name: 'fast', conclusion: 'success' }] }],
    ['two verdicts', /verdict is success/, one, run, { jobs: [...verdict('success').jobs, ...verdict('success').jobs] }],
  ];
  for (const [what, why, papers, of, jobs] of doubts) {
    const got = await ask(papers, of, jobs);
    assert.equal(got.run, null, what);
    assert.match(got.why, why, what);
  }
  assert.match((await provenBy('HEAD', REPO, () => Promise.reject(new Error('never asked')))).why, /"HEAD" is not a tree/);
});

test('one bad paper does not hide a good one', async () => {
  const two = { artifacts: [{ ...paper, workflow_run: { id: 1 } }, paper] };
  const got = await provenBy(T, REPO, (path) => answers(two, run, verdict(path.includes('/runs/1/') ? 'failure' : 'success'))(path));
  assert.equal(got.run, '7');
});

test('only a pull request or the queue may reuse, and never for a release', () => {
  for (const event of ['pull_request', 'merge_group']) {
    assert.equal(mayReuse(event, 'false'), true, event);
    for (const certify of ['true', '', 'maybe']) assert.equal(mayReuse(event, certify), false, `${event} ${certify}`);
  }
  for (const event of ['push', 'schedule', 'workflow_dispatch', '']) assert.equal(mayReuse(event, 'false'), false, event);
});

test('the command asks GitHub about the files that are checked out, and writes what the jobs read', async (t) => {
  const repo = join(import.meta.dirname, '../..'), tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repo, encoding: 'utf8' }).trim();
  const seen: string[] = [];
  let status = 200;
  const server = createServer((req, res) => {
    seen.push(`${req.headers.authorization ?? ''} ${req.url ?? ''}`);
    res.writeHead(status).end(JSON.stringify(answer({ artifacts: [{ ...paper, name: paperName(tree) }] }, run, verdict('success'), req.url ?? '')));
  });
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  t.after(() => { server.close(); });
  const at = server.address();
  assert.ok(at !== null && typeof at === 'object');
  const dir = mkdtempSync(join(tmpdir(), 'same-tree-')), out = join(dir, 'out');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const env = { PATH: process.env['PATH'] ?? '', GITHUB_API_URL: `http://127.0.0.1:${at.port}`, GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 'secret' };
  const go = async (...args: string[]) =>
    (await promisify(execFile)(process.execPath, [join(repo, 'packages/ci/same-tree.ts'), ...args, '--github-output', out], { cwd: repo, env })).stdout;
  assert.match(await go('--event', 'merge_group', '--certify', 'false'), /is proven: run 7 was green/);
  assert.equal(seen[0], `Bearer secret /repos/o/r/actions/artifacts?name=${paperName(tree)}&per_page=20`);
  status = 403;
  assert.match(await go('--event', 'merge_group', '--certify', 'false'), /runs in full: could not ask: GitHub answered 403/);
  const before = seen.length;
  assert.match(await go('--event', 'merge_group', '--certify', 'true'), /runs in full: this run proves everything itself/);
  assert.equal(seen.length, before, 'a release asks nobody');
  assert.equal(readFileSync(out, 'utf8'), ['true', 'false', 'false'].map((p) => `tree=${tree}\nproven=${p}\n`).join(''));
});
