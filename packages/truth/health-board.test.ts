import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function board(checks: readonly Readonly<Record<string, unknown>>[]) {
  const dir = mkdtempSync(join(tmpdir(), 'health-board-'));
  made.push(dir);
  writeFileSync(join(dir, 'health.json'), JSON.stringify({ checks }));
  writeFileSync(join(dir, 'one.test.mjs'), "import { test } from 'node:test';\ntest('a <b>', () => {});\n");
  const r = spawnSync(process.execPath, [join(import.meta.dirname, 'bin/siso-health-board.ts'), '--config', join(dir, 'health.json'),
    '--repo', dir, '--html', join(dir, 'board.html')], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr, html: (): string => readFileSync(join(dir, 'board.html'), 'utf8') };
}

const COUNTED = { name: 'files', run: 'echo "12 files checked"', saw: '(\\d+) files checked' };
const TESTS = { name: 'tests', run: 'node --test one.test.mjs' };

test('checks that say what they saw are green', () => {
  const r = board([COUNTED, TESTS]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /health-board: GREEN, 2 of 2/);
  assert.match(r.html(), /<h1>GREEN<\/h1>/);
});

test('planted: a quiet success, a count of nothing and a skipped test are not measured, never a pass', () => {
  const r = board([
    { name: 'quiet', run: 'true' },
    { name: 'none', run: 'echo "0 files checked"', saw: '(\\d+) files checked' },
    { name: 'skipped', run: `node -e "console.log('# tests 3\\n# skipped 1')"` },
    { name: 'gone', run: 'no-such-command-here' },
    { name: '<script>', run: 'node --test no-such-*.mjs; true' },
  ]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /health-board: UNPROVEN, 0 of 5/);
  assert.doesNotMatch(r.html(), /<script>/);
});

test('planted: a check over its own limit is stopped and red, and a failing one is red', () => {
  const began = Date.now();
  const r = board([{ name: 'hangs', run: 'sleep 30', limitMs: 200 }, { name: 'broken', run: 'echo boom; exit 3' }, COUNTED]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /hangs: over its limit of 200 ms/);
  assert.match(r.out, /broken: exit 3: boom/);
  assert.ok(Date.now() - began < 10_000, 'the hung check was killed');
});

test('a board with no checks proves nothing, and bad settings are refused', () => {
  assert.equal(board([]).code, 2);
  assert.match(board([{ name: 'x' }]).out, /needs a "name" and a "run" line/);
});
