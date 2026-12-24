// Real processes let go at the same instant, for a race no single process can show.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { mapBounded } from '../packages/contract/contract.api.ts';

/** One process per entry of `argvs`, each running the module text `script` with that argv. A script says it is loaded with
 *  `await go()`, which returns when all of them are. Returns what each printed after that; any exit but 0 fails the test, and so does one still
 *  running after 30 s: a wait that never ends is a red test, not a stuck run. */
export async function together(t: TestContext, argvs: readonly (readonly string[])[], script: string): Promise<string[]> {
  const go = `const go = () => new Promise((run) => {
  process.stdin.once('data', () => { process.stdin.destroy(); run(); });
  process.stdout.write('ready');
});
`;
  const kids = argvs.map((argv) => spawn(process.execPath, ['--input-type=module', '-e', go + script, ...argv],
    { stdio: ['pipe', 'pipe', 'inherit'], timeout: 30_000, killSignal: 'SIGKILL' }));
  t.after(() => { for (const k of kids) k.kill('SIGKILL'); });
  await mapBounded(kids, kids.length, (k) => once(k.stdout, 'data'));
  const said = kids.map(() => '');
  for (const [i, k] of kids.entries()) k.stdout.on('data', (d: Buffer) => { said[i] += d.toString(); });
  const ended = mapBounded(kids, kids.length, async (k) => (await once(k, 'close'))[0] as number | null);
  for (const k of kids) k.stdin.write('go');
  assert.deepEqual(await ended, kids.map(() => 0));
  return said;
}
