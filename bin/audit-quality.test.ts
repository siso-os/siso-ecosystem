import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inputsKey } from '../packages/deploy/index.ts';
import { makeTmp, put } from '../test-support/support.ts';
import { audit } from '../test-support/audit.ts';

test('graph lint detects a dependency closing a cycle', t => {
  const dir = makeTmp(t), asOf = '2026-01-01', node = { level: 'L1_DOMAIN', reviewBy: asOf };
  const a = { ...node, id: 'a', edges: { decomposesInto: ['b'] } }, b = { ...node, id: 'b' };
  assert.deepEqual(audit(dir, 'graph', { asOf, nodes: [a, b] }, 0)['findings'], []);
  const circular = { ...b, edges: { dependsOn: [{ targetId: 'a' }] } };
  assert.partialDeepStrictEqual(audit(dir, 'graph', { asOf, nodes: [a, circular] }, 1), { findings: [{ code: 'STRUCTURAL_CYCLE' }] });
});

test('organ promotion needs both a measurable gain and readable contrast', t => {
  const dir = makeTmp(t), baseline = { id: 'v1', passRate: 1, mutantKills: 4, lines: 100, latencyMs: 10 };
  const candidate = { organ: 'RecordTable', version: '2', wcagContrastMin: 4.5, mobile390Pass: true, desktop1280Pass: true,
    ariaErrors: 0, metrics: { ...baseline, id: 'v2', lines: 90 } };
  assert.equal(audit(dir, 'organ', { baseline, candidate }, 0)['reason'], 'ADMIT_MONOTONE_DEFLATION');
  assert.equal(audit(dir, 'organ', { baseline, candidate: { ...candidate, wcagContrastMin: 4 } }, 1)['reason'], 'REJECT_WCAG_CONTRAST_4');
});

test('brief budget preserves a whole citation or fails without a partial answer', t => {
  const dir = makeTmp(t), question = 'replay';
  const index = { schema: 'knowledge-compiler.index/1', claims: [], entries: [{ id: 'r1', topic: question, aliases: [],
    status: 'current', summary: 'Retry once', home: 'guide.md:1', supersededBy: null }] };
  const answer = 'r1 · replay — Retry once [guide.md:1]\n', bytes = Buffer.byteLength(answer);
  assert.equal(audit(dir, 'brief', index, 0, { question, bytes })['answer'], answer);
  assert.equal(audit(dir, 'brief', index, 1, { question, bytes: bytes - 1 })['answer'], '');
});

test('traced keys include opened file bytes and a previously missing dependency', t => {
  const dir = makeTmp(t);
  put(dir, { src: 'v1' });
  const expected = inputsKey(dir, 'build', [{ kind: 'S', path: 'optional' }, { kind: 'O', path: 'src' }]);
  const trace = { trace: 'O src\nS optional\nO src', salt: 'build', expected };
  assert.deepEqual(audit(dir, 'trace-key', trace, 0), { ok: true, key: expected, inputs: 2 });
  put(dir, { src: 'v2' });
  assert.notEqual(audit(dir, 'trace-key', trace, 1)['key'], expected);
  put(dir, { src: 'v1', optional: '' });
  assert.notEqual(audit(dir, 'trace-key', trace, 1)['key'], expected);
});

test('diet trims oversized passing output with a spill marker and preserves failing output', t => {
  const dir = makeTmp(t), body = Array.from({ length: 40 }, (_, i) => `line-${i} ${'x'.repeat(25)}\n`).join('');
  const trimmed = audit(dir, 'diet', { cap: 500, line: 120, exit: 0, handle: 'abc123', label: 'test', body }, 0);
  assert.match(String(trimmed['output']), /\[siso-spill abc123 test /);
  const failed = audit(dir, 'diet', { cap: 500, line: 120, exit: 1, handle: 'abc123', label: 'test', body }, 0);
  assert.equal(failed['output'], body);
});
