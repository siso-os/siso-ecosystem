// reason-check on real cards: a genuine card passes; each planted rubber stamp, gap or copy fails closed, in process and
// through the real CLI binary (file and --stdin), with the 0/1/2 exit contract.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put, runTs } from '../../test-support/support.ts';
import { AXIOM_IDS, AXIOMS, checkReasonCard, plainProblem } from './reason.ts';

const CLI = 'bin/siso-agent-kit.ts';
const GOOD = {
  problemInPlainEnglish: 'Two scripts each keep their own copy of the release list, and they drift apart within a week.',
  axiomsChecked: {
    'AX-1': 'The release list lives only in releases.json; both scripts import it and the second copy is deleted.',
    'AX-2': 'The deploy job reads it on every run today, and the file is committed so it survives restarts and handoffs.',
    'AX-3': 'Proved by running the deploy job against a real temp checkout on disk, not a stubbed file reader.',
    'AX-4': 'A missing or unparsable releases.json stops the deploy with exit 1 instead of shipping an empty list.',
    'AX-5': 'A unit test diffs both scripts against the file on every push, so no agent has to remember the rule.',
  },
  falsifier: 'If a script still ships a release that is absent from releases.json, the single-source claim is wrong.',
  zeroTokenGuard: 'The push gate runs the release-list test; a drifted copy turns the check red with no agent reading.',
} as const;
const withAxiom = (id: string, v: unknown): Record<string, unknown> => ({ ...GOOD, axiomsChecked: { ...GOOD.axiomsChecked, [id]: v } });

test('a genuine card passes, and the template names exactly the five axioms', () => {
  assert.deepEqual(checkReasonCard(GOOD), []);
  assert.deepEqual([...AXIOM_IDS], ['AX-1', 'AX-2', 'AX-3', 'AX-4', 'AX-5']);
  for (const id of AXIOM_IDS) assert.ok(AXIOMS[id].length > 40, `${id} has a real question`);
});

test('planted rubber stamps fail closed: yes, n/a, TBD, too short, too few words, empty, non-string', () => {
  for (const stamp of ['yes', 'n/a', 'TBD', 'LGTM', 'see above', 'ok done', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '', '   ', 42, null]) {
    const problems = checkReasonCard(withAxiom('AX-3', stamp));
    assert.ok(problems.some((p) => p.startsWith('axiomsChecked.AX-3')), `stamp ${JSON.stringify(stamp)} must be refused: ${problems.join(' | ')}`);
  }
  assert.match(plainProblem('falsifier', 'yes') ?? '', /rubber stamp/);
  assert.equal(plainProblem('falsifier', GOOD.falsifier), null);
});

test('a missing falsifier, guard or problem statement fails closed', () => {
  for (const key of ['falsifier', 'zeroTokenGuard', 'problemInPlainEnglish'] as const) {
    const { [key]: _drop, ...rest } = GOOD;
    assert.deepEqual(checkReasonCard(rest), [`${key} is missing or empty`]);
  }
});

test('a pasted-twice answer, a restated question, a missing axiom or an unknown key fails closed', () => {
  const twice = withAxiom('AX-4', GOOD.axiomsChecked['AX-2']);
  assert.ok(checkReasonCard(twice).some((p) => p.includes('AX-4 repeats AX-2')));
  assert.ok(checkReasonCard(withAxiom('AX-5', AXIOMS['AX-5'])).some((p) => p.includes('restates the question')));
  const { 'AX-1': _gone, ...four } = GOOD.axiomsChecked;
  assert.deepEqual(checkReasonCard({ ...GOOD, axiomsChecked: four }), ['axiomsChecked.AX-1 is missing or empty']);
  assert.ok(checkReasonCard(withAxiom('AX-6', 'an extra axiom nobody asked for, written out at length')).some((p) => p.includes('unknown axiom "AX-6"')));
  assert.deepEqual(checkReasonCard({ ...GOOD, approvedBy: 'me' }), ['unknown key "approvedBy"']);
  assert.deepEqual(checkReasonCard([]), ['card is not a JSON object']);
  assert.ok(checkReasonCard({ ...GOOD, axiomsChecked: [] }).includes('axiomsChecked must map AX-1..AX-5 to answers'));
});

test('CLI: reason-check reads a file or --stdin; 0 genuine, 1 refused or unparsable, 2 usage', (t) => {
  const dir = makeTmp(t, 'reason');
  put(dir, { 'good.json': GOOD, 'stamped.json': withAxiom('AX-1', 'yes'), 'broken.json': '{ not json' });
  const ok = runTs(CLI, ['reason-check', join(dir, 'good.json')]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^OK reason card/);
  const bad = runTs(CLI, ['reason-check', join(dir, 'stamped.json')]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /REFUSED reason card\n {2}axiomsChecked\.AX-1 is a rubber stamp/);
  assert.equal(runTs(CLI, ['reason-check', '--stdin'], { input: JSON.stringify(GOOD) }).status, 0);
  assert.equal(runTs(CLI, ['reason-check', '--stdin'], { input: JSON.stringify(withAxiom('AX-2', 'n/a')) }).status, 1);
  assert.equal(runTs(CLI, ['reason-check', join(dir, 'broken.json')]).status, 1);
  assert.equal(runTs(CLI, ['reason-check']).status, 2);
});
