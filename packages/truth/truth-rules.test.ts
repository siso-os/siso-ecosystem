import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { evaluateMutantRun, judgeAnswer, negatedRefusal, probeAgrees } from './truth-rules.ts';

const REFUSAL = /no site publisher is connected|\bNO_SITE\b/;

describe('truth-rules (WH-03 / WF-06 / WB-11 / WB-12)', () => {
  test('negatedRefusal flags negative assertions and fails closed on positive or compound checks', () => {
    assert.equal(negatedRefusal("assert.doesNotMatch(out, /no site publisher is connected/, 'x');", REFUSAL), true);
    assert.equal(negatedRefusal("assert.ok(!log.includes('no site publisher is connected'), 'x');", REFUSAL), true);
    assert.equal(negatedRefusal('assert.match(out, /no site publisher is connected/);', REFUSAL), false);
    assert.equal(
      negatedRefusal("assert.ok(!log.includes('no site publisher is connected') || r.code === 'NO_SITE');", REFUSAL),
      false,
    );
  });

  test('judgeAnswer reports provider-airgapped only when provider was dialed or fence logged it', () => {
    assert.equal(judgeAnswer(503, 'SERVICE_UNAVAILABLE', '', 1, 'fence:'), 'provider-airgapped');
    assert.equal(judgeAnswer(503, 'SERVICE_UNAVAILABLE', 'fence: api.example\n', 0, 'fence:'), 'provider-airgapped');
    assert.equal(judgeAnswer(503, 'SERVICE_UNAVAILABLE', '', 0, 'fence:'), 'not-wired');
    assert.equal(judgeAnswer(503, 'INTERNAL_BUSY', '', 0, 'fence:'), 'unexpected-503');
    assert.equal(judgeAnswer(500, 'INTERNAL', '', 3, 'fence:'), 'unmapped-500');
    assert.equal(judgeAnswer(500, 'PG', 'ERROR 42501: permission denied for table ledger', 0, 'fence:'), 'grant-denied');
    assert.equal(judgeAnswer(200, 'OK', '', 0, 'fence:'), 'ok');
  });

  test('probeAgrees accepts { data, meta } envelope only on bare ops probes', () => {
    const v3 = { status: 200, shape: { data: { status: 'string', sha: 'string' }, meta: {} } };
    assert.equal(probeAgrees('/health', { status: 200, shape: { status: 'string' } }, v3), true);
    assert.equal(probeAgrees('/api/v1/x', { status: 200, shape: { status: 'string' } }, v3), false);
    assert.equal(probeAgrees('/health', { status: 200, shape: { status: 'number' } }, v3), false);
  });

  test('evaluateMutantRun requires 100% baseline-green kills and flags theater, dead-sites & unguarded invariants', () => {
    const clean = evaluateMutantRun(
      [
        { id: 'M-1', invariant: 'money.ledger', baselineGreen: true, killedOnBaselineGreen: true },
        { id: 'M-2', invariant: 'auth.tenant', baselineGreen: true, killedOnBaselineGreen: true },
      ],
      ['money.ledger', 'auth.tenant'],
    );
    assert.equal(clean.ok, true);
    assert.equal(clean.killRatePct, 100);

    const planted = evaluateMutantRun(
      [
        { id: 'M-1', invariant: 'money.ledger', baselineGreen: false, killedOnBaselineGreen: true },
        { id: 'M-2', invariant: 'auth.tenant', baselineGreen: true, killedOnBaselineGreen: false, canaryKilled: true },
        { id: 'M-3', invariant: 'stream.fanout', baselineGreen: true, killedOnBaselineGreen: false, canaryKilled: false },
      ],
      ['money.ledger', 'auth.tenant', 'pitr.restore'],
    );
    assert.equal(planted.ok, false);
    assert.equal(planted.killed, 0);
    assert.ok(planted.findings.some((f) => f.includes('baseline-red')));
    assert.ok(planted.findings.some((f) => f.includes('THEATER')));
    assert.ok(planted.findings.some((f) => f.includes('DEAD-SITE')));
    assert.ok(planted.findings.some((f) => f.includes('pitr.restore: no baseline-green guard')));
  });
});
