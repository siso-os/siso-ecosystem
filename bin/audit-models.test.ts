import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';
import { makeTmp, put, runTs } from '../test-support/support.ts';
import { sessionCheck } from './audit/models.ts';

function audit(cwd: string, command: string, data: Record<string, unknown> | readonly unknown[], status: number) {
  put(cwd, { 'input.json': data });
  const result = runTs('bin/siso.ts', ['audit', command, 'input.json'], { cwd });
  assert.equal(result.status, status, result.stderr + result.stdout);
  return parseJson(result.stdout);
}

test('all six orders run, including both winners of a parent/child lease race', t => {
  const dir = makeTmp(t);
  const claims = [{ owner: 'a', path: 'src' }, { owner: 'b', path: 'scripts' }, { owner: 'c', path: 'docs' }];
  assert.deepEqual(audit(dir, 'leases', claims, 0), { ok: true, orders: 6, blocked: [] });
  assert.deepEqual(audit(dir, 'leases', claims.with(2, { owner: 'c', path: 'src/file' }), 1), { ok: false, orders: 6, blocked: [0, 2] });
});

test('the relay needs delivery on the current socket and rejects buffer overflow', t => {
  const dir = makeTmp(t);
  const events = [{ kind: 'dial', now: 0 }, { kind: 'accepted', now: 1, epoch: 1 },
    { kind: 'source-bytes', now: 2, bytes: 3 }, { kind: 'drained', now: 3, epoch: 1, bytes: 3 }];
  const trace = { events, maxBufferedBytes: 4, maxStallMs: 8, refusalLimit: 2 };
  assert.partialDeepStrictEqual(audit(dir, 'relay', trace, 0), { flowing: true });
  assert.partialDeepStrictEqual(audit(dir, 'relay', { ...trace, events: events.slice(0, 3) }, 1), { flowing: false });
  assert.partialDeepStrictEqual(audit(dir, 'relay', { ...trace, maxBufferedBytes: 2 }, 1),
    { actions: [{ kind: 'destroy', reason: 'overflow' }] });
});

test('proved classification distinguishes a lost answer and schema drift from a successful write', t => {
  const dir = makeTmp(t), row = { status: 200, challenged: false, signedOut: false, shapeOk: true };
  assert.deepEqual(audit(dir, 'writes', [row], 0), { ok: true, outcomes: ['ok'] });
  assert.deepEqual(audit(dir, 'writes', [{ ...row, status: null }, { ...row, shapeOk: false }], 1),
    { ok: false, outcomes: ['unknown-in-flight', 'shape-drift'] });
});

test('both session searches detect a reducer that drops commands, with a replayable seed and shortest path', async t => {
  const plan = { depth: 2, sessions: 10, seed: 7 };
  assert.deepEqual(audit(makeTmp(t), 'session', plan, 0), {
    ok: true, bounded: { oracle: 'model', depth: 2, steps: 120, counterexample: null },
    sessions: 10, failingSeed: null, violations: [],
  });
  const result = await sessionCheck(plan, session => ({ session, outcome: 'rejected', reason: 'dropped' }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.bounded.counterexample?.actions, ['go-live r0']);
  assert.equal(result.failingSeed, 7);
  assert.ok(result.violations.some(v => v.broken.includes('model-divergence')));
  await assert.rejects(sessionCheck({ ...plan, depth: 6 }), /integer/);
});
