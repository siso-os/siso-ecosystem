// SPDX-License-Identifier: MIT
// Catches: a skip for a run that would now be red (an input changed, the clock or chance decided it, or a file changed while it ran), a
// shadow that hides the exit code of what it runs, and one that never finds anything to skip. The recorder is Linux only.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { recorderIn, shadow } from './index.ts';
import type { Shadow } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'proved-skip-test-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
const recorder = recorderIn(join(dir, 'store')), linux = process.platform === 'linux', env = { PATH: process.env['PATH'], HOME: dir };
const run = (...command: string[]): Shadow | null => recorder === null ? null : shadow(join(dir, 'store'), recorder, command, env);
const says = (s: Shadow | null): string => s === null ? 'no recorder' : `${s.would} ${String(s.exit)}${s.wrong ? ' wrong' : ''}${s.lost.length === 0 ? ' kept' : ''}`;
const expect = (got: (Shadow | null)[], want: string[]): void => { assert.deepEqual(got.map(says), linux ? want : want.map(() => 'no recorder'), JSON.stringify(got)); };

test('a pass is kept, stands while its file stays the same, and not when it changes', () => {
  const f = join(dir, 'word'), ask = ['sh', '-c', `[ "$(cat ${f})" = good ]`];
  writeFileSync(f, 'good');
  const first = run(...ask), again = run(...ask);
  writeFileSync(f, 'evil');
  expect([first, again, run(...ask)], ['run 0 kept', 'skip 0 kept', 'run 1']);
});

test('a node that looks at the clock or at chance is never kept, one that does not is', () => {
  const node = (code: string): Shadow | null => { const f = join(dir, 'code.cjs'); writeFileSync(f, code); return run(process.execPath, f); };
  expect([node('Date.now()'), node('Math.random()'), node('require("fs").statSync(__filename).mtimeMs'), node('1')], ['run 0', 'run 0', 'run 0 kept', 'run 0 kept']);
});

test('a file that another program changes while the run goes on is not what it passed on', () => {
  const f = join(dir, 'during');
  writeFileSync(f, 'good');
  const got = run('sh', '-c', `read x < ${f}; echo evil > ${f}; [ "$x" = good ]`);
  expect([got], ['run 0']);
});

test('a second tracer inside is named, not only failed', () => {
  const got = run(recorder ?? '', join(dir, 'inner'), 'true');
  assert.equal(got?.lost.some((l) => l.startsWith('a tracer of its own')) ?? false, linux, JSON.stringify(got));
});
