// Catches: AUDIT-111-P06b reported as mended while nothing promises that somebody takes the way out of a watched release.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTmp, put, ROOT, runTs } from '../../test-support/harness.ts';

const REPRO = 'test/bugs/releaseends-unchecked/repro.ts';

test('the way out of a watched release is open until a core promises both halves of it', (t) => {
  const said = (cores: Readonly<Record<string, string>>): [number, string] => {
    const d = makeTmp(t, 'way-out');
    put(d, { 'packages/formal/README.md': '', ...Object.fromEntries(Object.entries(cores).map(([c, text]) => [`packages/formal/${c}/src/main.rt`, text])) });
    const r = runTs(REPRO, [], { cwd: d });
    return [r.status, r.stdout.trim()];
  };
  const ends = '  ensures release_ends x\n', taken = '  ensures way_out_is_taken x\n';
  const line = (a: string, b: string): string => `a watched release ends when it is not left alone: ${a}; that it is not left alone: ${b}`;
  assert.deepEqual(said({ 'a-core': ends }), [1, line('proved', 'checked by nothing')]);
  assert.deepEqual(said({ 'a-core': taken }), [1, line('checked by nothing', 'proved')]);
  assert.deepEqual(said({ 'a-core': ends, 'b-core': taken }), [0, line('proved', 'proved')]);
  const neither = [1, line('checked by nothing', 'checked by nothing')];
  assert.deepEqual(said({ 'a-core': `// ${ends}// ${taken}`, notes: ends + taken }), neither, 'no comment and no other folder promises a thing');
  assert.equal(runTs(REPRO, [], { cwd: ROOT }).status, 1, 'and here it is open');
});
