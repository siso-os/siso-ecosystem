import assert from 'node:assert/strict';
import test from 'node:test';
import { mayReuse, provenBy, provenName } from './same-tree.ts';

const T = 'a'.repeat(40), REPO = 'o/r', NAME = { full_name: REPO };
const green = {
  repository: NAME, head_repository: NAME, path: '.github/workflows/verify.yml', event: 'pull_request', status: 'completed', conclusion: 'success',
};
const paper = { name: provenName(T), expired: false, workflow_run: { id: 7 } };
const asked = (artifacts: unknown, run: unknown) => provenBy(T, REPO, (path) => Promise.resolve(path.includes('/artifacts?') ? artifacts : run));

test('exactly these files, green in our own pull request or queue, are proven', async () => {
  assert.deepEqual(await asked({ artifacts: [paper] }, green), { run: '7', why: 'run 7 was green on exactly these files' });
  assert.equal((await asked({ artifacts: [paper] }, { ...green, event: 'merge_group' })).run, '7');
});

test('any doubt about the run means everything runs', async () => {
  const doubts: Readonly<Record<string, [unknown, unknown]>> = {
    'no paper': [{ artifacts: [] }, green],
    'the answer has no list': [{ message: 'Bad credentials' }, green],
    'a paper for other files': [{ artifacts: [{ ...paper, name: provenName('b'.repeat(40)) }] }, green],
    'a paper that has expired': [{ artifacts: [{ ...paper, expired: true }] }, green],
    'a fork': [{ artifacts: [paper] }, { ...green, head_repository: { full_name: 'stranger/r' } }],
    'another repo': [{ artifacts: [paper] }, { ...green, repository: { full_name: 'stranger/r' } }],
    'another workflow': [{ artifacts: [paper] }, { ...green, path: '.github/workflows/mine.yml' }],
    'a run by hand': [{ artifacts: [paper] }, { ...green, event: 'workflow_dispatch' }],
    'a red run': [{ artifacts: [paper] }, { ...green, conclusion: 'failure' }],
    'a run still going': [{ artifacts: [paper] }, { ...green, status: 'in_progress' }],
    'a run nobody can read': [{ artifacts: [paper] }, null],
  };
  for (const [what, [artifacts, run]] of Object.entries(doubts)) assert.equal((await asked(artifacts, run)).run, null, what);
  assert.equal((await provenBy('HEAD', REPO, () => Promise.reject(new Error('never asked')))).run, null, 'not a tree');
});

test('one bad paper does not hide a good one', async () => {
  const two = { artifacts: [{ ...paper, workflow_run: { id: 1 } }, paper] };
  const red = { ...green, conclusion: 'failure' };
  const got = await provenBy(T, REPO, (path) => Promise.resolve(path.includes('/artifacts?') ? two : path.endsWith('/1') ? red : green));
  assert.equal(got.run, '7');
});

test('a release, a weekly run and a run by hand prove everything themselves', () => {
  const may = [['pull_request', 'false'], ['merge_group', 'false'], ['push', '']] as const;
  const never = [
    ['merge_group', 'true'], ['merge_group', ''], ['pull_request', 'true'], ['push', 'true'], ['schedule', ''], ['workflow_dispatch', ''], ['', ''],
  ] as const;
  for (const [event, certify] of may) assert.equal(mayReuse(event, certify), true, `${event} ${certify}`);
  for (const [event, certify] of never) assert.equal(mayReuse(event, certify), false, `${event} ${certify}`);
});
