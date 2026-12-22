import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const START = `const { TemplatePool } = await import(${JSON.stringify(new URL('./pg-template-pool.ts', import.meta.url).href)});
const pool = TemplatePool.start({ template_main: '' }, { baseDir: process.argv[1] });
process.stdout.write(pool.root);`;

test('a test that is killed takes its server and its folder with it', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gone-'));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `${START} process.stdin.resume();`, base], { stdio: ['pipe', 'pipe', 'inherit'] });
  const root = String((await once(child.stdout, 'data'))[0]);
  const server = createConnection(join(root, '.s.PGSQL.5432')); // stays open for as long as the server runs
  await once(server, 'connect');
  const stopped = once(server.resume(), 'close');
  child.kill('SIGKILL');
  await stopped;
  await t.waitFor(() => { assert.equal(existsSync(root), false); }, { timeout: 20_000 }); // the folder goes right after the server
});

test('a process that ends by itself is not held open by the watch on it', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gone-'));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `${START} pool.close();`, base], { stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.resume();
  assert.deepEqual(await once(child, 'exit'), [0, null]);
});
