// A real kill: the mover is a program, it dies by SIGKILL just after visitors were sent to the new version, and an undo that
// lives in a program of its own brings the old one back. Nobody helps it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { realSite } from './example/site.ts';

test('a mover killed half way leaves the old version serving, with nothing lost and work done once', async (t) => {
  const site = await realSite();
  t.after(() => site.close());
  // Its seventh call sends visitors to the new one.
  const mover = spawn(process.execPath, [join(import.meta.dirname, 'example/site.ts'), 'move', site.dir, '7'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [said] = await once(mover.stdout, 'data');
  assert.equal(String(said), 'did point new\n');
  const half = await site.standing();
  assert.deepEqual([half.serving, half.working], ['new', []], 'half moved: this is what must not last');
  mover.kill('SIGKILL');
  for (let i = 0; i < 1_500 && !existsSync(join(site.dir, 'undone')); i++) await wait(10);
  const { longestGapMs, ...end } = await site.standing();
  assert.deepEqual(end, { serving: 'old', working: ['old'], mostWorking: 1, lost: 0 });
  assert.ok(longestGapMs > 0 && longestGapMs < 10_000);
});
