// siso-doc-gc on bedrock itself: exit 0 with no finding, and read-only (git status unchanged after). It needs bedrock's
// own .git (the GC reads commit dates), so it lives apart from the planted-fault tests a mutant clone runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

const BEDROCK = join(import.meta.dirname, '..');
const CLI = join(BEDROCK, 'bin', 'siso-doc-gc.ts');

test('siso-doc-gc on real bedrock: exits 0 with --now 2026-12-09 and writes nothing', () => {
  const status = (): string => spawnSync('git', ['status', '--porcelain'], { cwd: BEDROCK, encoding: 'utf8' }).stdout;
  const before = status();
  const r = spawnSync(process.execPath, [CLI, '--repo', BEDROCK, '--now', '2026-12-09'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^siso-doc-gc: ok, \d+ inbox doc\(s\), \d+ permanent doc\(s\), no finding\n$/);
  assert.equal(status(), before);
});
