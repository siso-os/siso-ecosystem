// The stopwatch must not change what it times.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { count } from './index.ts';
import { endGroup, groupLives, sawAll } from './count.ts';

const alive = (pid: number): boolean => { try { return process.kill(pid, 0); } catch { return false; } };

test('the stopwatch leaves no trace in the program it times, and its seconds are its own', async () => {
  const open = 'for i in 3 4 5 6 7 8 9; do if { true >&$i; } 2>/dev/null; then echo "$i is open"; fi; done; printf "no newline" >&2; exit 7';
  const from = performance.now(), seen = await count(['/bin/sh', '-c', open], { cwd: tmpdir() });
  assert.deepEqual([seen.code, seen.stdout, seen.stderr], [7, '', 'no newline']);
  assert.ok(seen.cost.wallMs > 0 && seen.cost.wallMs <= performance.now() - from, 'its own seconds, not the clock\'s');
  assert.ok( (process.platform !== 'darwin' || (seen.cost.instructions ?? 0) > 0));
});

test('a run past its limit is ended with all that it started, and has no exit code', async () => {
  // One waits for its helper. The other says it is done while its helper still runs and holds its output open.
  const late = (sh: string): ReturnType<typeof count> => count(['sh', '-c', sh], { cwd: tmpdir(), limitMs: 3000 });
  for (const r of await Promise.all([late('sleep 60 & echo $!; wait'), late('sleep 60 & echo $!')])) {
    assert.ok(r.code === null && r.cost.wallMs < 20_000, JSON.stringify(r));
    const helper = Number(r.stdout);
    assert.ok(helper > 0);
    for (let i = 0; i < 100 && alive(helper); i++) await wait(20);
    assert.equal(alive(helper), false, 'its helper is gone too');
  }
});

test('asking whether a program is there ends nothing, and ending what has already ended is no error', async () => {
  const child = spawn('sleep', ['20'], { detached: true, stdio: 'ignore' }), over = once(child, 'exit');
  assert.deepEqual([groupLives(child.pid), groupLives(undefined)], [true, false]);
  assert.equal(await Promise.race([over, wait(200, 'still there')]), 'still there');
  endGroup(child.pid, 'SIGKILL');
  assert.deepEqual(await over, [null, 'SIGKILL']);
  assert.equal(groupLives(child.pid), false);
  assert.doesNotThrow(() => { endGroup(child.pid, 'SIGKILL'); });
});

test('work done in a program it starts is not hidden from the race', async () => {
  const busy = `node -e "for (let n = 0; n < 5e8; n++);"`, cwd = tmpdir();
  const [own, helper] = await Promise.all([count(['sh', '-c', `exec ${busy}`], { cwd }), count(['sh', '-c', `${busy}; true`], { cwd })]);
  assert.ok(own.cost.cpuMs > 50 && helper.cost.cpuMs > 50, 'processor time has both');
  assert.deepEqual([sawAll(own.cost), sawAll(helper.cost)], [process.platform === 'darwin', false]);
});
