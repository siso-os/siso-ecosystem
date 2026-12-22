import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { test } from 'node:test';

const from = (file: string): string => JSON.stringify(new URL(file, import.meta.url).href);
/** What each way of starting leaves on the disk, as a program that says where. */
const WAYS = {
  'a pool of templates': `const { TemplatePool } = await import(${from('./pg-template-pool.ts')});
    const pool = TemplatePool.start({ template_main: '' }, { baseDir: base }); const root = pool.root;`,
  'a cluster': `const { findPgBin, TempCluster } = await import(${from('./pg-rollback-harness.ts')});
    const pool = new TempCluster(findPgBin(), { baseDir: base }); pool.start(); const root = pool.socketDir;`,
  'a folder whose server never started': `const { stopWhenGone } = await import(${from('./stop-when-gone.ts')});
    const root = (await import('node:fs')).mkdtempSync(base + '/none-'); stopWhenGone('/nowhere', root + '/data', root);`,
};

/** Runs `body` in a process group of its own and answers with what it printed first. */
async function run(base: string, body: string): Promise<{ child: ChildProcessByStdio<Writable, Readable, Readable>; said: string }> {
  const args = ['--input-type=module', '-e', `const base = process.argv[1]; ${body}`, base];
  const child = spawn(process.execPath, args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let wrong = '';
  child.stderr.on('data', (d: Buffer) => { wrong += d.toString(); });
  const early = once(child, 'exit').then(() => { throw new Error(`it ended before it said anything: ${wrong}`); });
  return { child, said: String((await Promise.race([once(child.stdout, 'data'), early]))[0]) };
}

for (const [way, body] of Object.entries(WAYS)) {
  test(`a killed process takes its server and its folder with it: ${way}`, async (t) => {
    const base = mkdtempSync(join(tmpdir(), 'gone-'));
    t.after(() => { rmSync(base, { recursive: true, force: true }); });
    const { child, said: root } = await run(base, `${body} process.stdout.write(root); process.stdin.resume();`);
    assert.equal(existsSync(root), true);
    const server = way.includes('never') ? null : createConnection(join(root, '.s.PGSQL.5432')); // open for as long as the server runs
    if (server) await once(server, 'connect');
    const stopped = server ? once(server.resume(), 'close') : null;
    process.kill(-(child.pid ?? 0), 'SIGKILL');
    await once(child, 'close'); // the watcher is done
    assert.equal(existsSync(root), false);
    await stopped;
  });
}

test('a process that ends by itself is not held open by the watch on it, and prints nothing', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'gone-'));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const { child } = await run(base, `${WAYS['a pool of templates']} process.stdout.write('up'); pool.close();`);
  const errors: string[] = [];
  child.stderr.on('data', (d: Buffer) => { errors.push(d.toString()); });
  assert.deepEqual([await once(child, 'close'), errors], [[0, null], []]);
});
