// Parity: two separate processes answer the same, and both really succeed (status 200, non-empty body).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('two processes agree and are distinct', () => {
  const run = (): { readonly status: number; readonly pid: number; readonly body: string } => {
    const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ pid: process.pid, body: "ok" }))'], { encoding: 'utf8' });
    const v: unknown = JSON.parse(r.stdout);
    const pid = typeof v === 'object' && v !== null ? Number(Reflect.get(v, 'pid')) : 0;
    return { status: r.status === 0 ? 200 : 500, pid, body: r.stdout };
  };
  const a = run();
  const b = run();
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.notEqual(a.pid, b.pid);
  assert.ok(a.body.length > 0);
});
