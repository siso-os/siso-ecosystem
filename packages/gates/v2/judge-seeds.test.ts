// .github/judge-seeds.sh reads the answer of the judge out of node's TAP. A test inside a `describe` is printed further in, and for five
// days the script took each green seed for a red one. Here node runs a small judge of the same shape in its place.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeTmp } from '../../../test-support/support.ts';

const SCRIPT = new URL('../../../.github/judge-seeds.sh', import.meta.url).pathname;
const NAME = "'a thousand planted mistakes'";
function judge(t: TestContext, body: string): { status: number | null; out: string } {
  const dir = makeTmp(t, 'judge-seeds'), file = join(dir, 'judge.test.mjs');
  writeFileSync(file, `import assert from 'node:assert/strict'; import { describe, test } from 'node:test';\n${body}\n`);
  const tap = `"${process.execPath}" --test --test-reporter=tap --test-name-pattern='a thousand' "${file}"`;
  writeFileSync(join(dir, 'node'), `#!/bin/sh\nexec ${tap}\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'getconf'), '#!/bin/sh\necho 2\n', { mode: 0o755 });
  // The third look at the clock is past the end: one seed exactly, and no second is waited for.
  writeFileSync(join(dir, 'date'), `#!/bin/sh\necho x >> "${dir}/looks"\n[ "$(wc -l < "${dir}/looks")" -gt 2 ] && echo 900 || echo 100\n`, { mode: 0o755 });
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const r = spawnSync('bash', [SCRIPT, '2', '7'], { cwd: dir, encoding: 'utf8', env: { ...env, PATH: `${dir}:${process.env['PATH'] ?? ''}` } });
  return { status: r.status, out: r.stdout + r.stderr };
}

test('a green judge is green, on its own and inside a describe', (t) => {
  for (const body of [`test(${NAME}, () => {});`, `describe('engine-judge', () => { test(${NAME}, () => {}); });`]) {
    const { status, out } = judge(t, body);
    assert.equal(status, 0, out);
    assert.match(out, /^judge-seeds: 1 seeds of about 2200 plants each, 0 red\n$/);
  }
});

test('PLANTED: a judge that misses one is red and says what, and one that ran no such test is red too', (t) => {
  const red = judge(t, `describe('engine-judge', () => { test(${NAME}, () => { assert.equal('missed', 'caught', 'plant 12 was missed'); }); });`);
  assert.equal(red.status, 1);
  assert.match(red.out, /RED JUDGE_SEED=7-1\n[^]*plant 12 was missed/);
  assert.equal(judge(t, "test('something else', () => {});").status, 1);
});

test('the judge still has the test that the script asks for', () => {
  assert.match(readFileSync(new URL('engine-judge.test.ts', import.meta.url), 'utf8'), /test\('a thousand planted mistakes/);
});
