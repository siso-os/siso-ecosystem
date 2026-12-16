import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';
import { compileDocument } from './siso-trace-compile.ts';

const step = { step: 1, tool: 'lookup', sideEffect: 'none', args: { name: 'original' }, output: 42 };
const document = (changes = {}) => JSON.stringify({ trace: [{ ...step, ...changes }], inputs: { name: 'original' } });
const invoke = (input: string) => spawnSync(process.execPath, ['bin/siso-trace-compile.ts'], { input, encoding: 'utf8', timeout: 15000 });

test('a sealed module goes to stdout and never embeds recorded input or output', () => {
  const result = invoke(document());
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const expected = compileDocument(document());
  assert.deepEqual(parseJson(result.stdout), expected);
  assert.deepEqual(Object.keys(expected), ['ok', 'source', 'seal']);
  assert.match(expected.seal ?? '', /^[0-9a-f]{64}$/);
  assert.match(expected.source ?? '', /user_input/);
  assert.doesNotMatch(expected.source ?? '', /original/);
  assert.ok(compileDocument(document({ sideEffect: 'reversible' })).ok);
});

test('stdin cannot certify its own irreversible action, and invalid data stays out of diagnostics', () => {
  const input = JSON.stringify({ trace: [{ ...step, sideEffect: 'irreversible' }],
    coverage: { 1: { required: ['a'], observed: ['a'] } } });
  const refused = invoke(input);
  assert.equal(refused.status, 1);
  assert.deepEqual(parseJson(refused.stdout), { ok: false, reason: 'INCOMPLETE_COVERAGE', steps: [1] });
  const bad = invoke('{"trace":[],"trace":[]}');
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^Invalid trace document/);
  for (const change of [{ step: '1' }, { tool: ' ' }, { args: [] }, { output: undefined }, { failed: 1 },
    { sideEffect: 'unknown' }, { operation: 'unrecognized' }]) assert.throws(() => compileDocument(document(change)), /invalid trace/);
  for (const invalid of ['null', '{}', '{"trace":[null]}', '{"trace":[],"inputs":[]}']) {
    assert.throws(() => compileDocument(invalid), /invalid/);
  }
  for (const operation of ['DECIDE', 'GENERATE']) assert.equal(compileDocument(document({ operation })).ok, false);
});
