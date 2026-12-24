// Real processes let go at the same instant, for a race no single process can show.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mapBounded } from '../packages/contract/contract.api.ts';

const GO = `const go = () => new Promise((run) => {
  process.stdin.once('data', () => { process.stdin.destroy(); run(); }); process.stdout.write('ready');
});
`;

/** One process per entry of `argvs`, each running the module text `script` with that argv. A script says it is loaded with
 *  `await go()`, which returns when all of them are. Returns what each printed after that. Any exit but 0 fails the test, and
 *  so does one still running after 10 s: a wait that never ends is a red test, not a stuck run. */
export async function together(argvs: readonly (readonly string[])[], script: string): Promise<string[]> {
  const said = argvs.map(() => '');
  let heard = 0;
  const kids = argvs.map((argv) => spawn(process.execPath, ['--input-type=module', '-e', GO + script, ...argv],
    { stdio: ['pipe', 'pipe', 'inherit'], timeout: 10_000, killSignal: 'SIGKILL' }));
  for (const [i, kid] of kids.entries()) kid.stdout.on('data', (d: Buffer) => {
    said[i] += d.toString();
    if (++heard === kids.length) for (const k of kids) k.stdin.write('go'); // nobody prints twice before this
  });
  const exits = await mapBounded(kids, kids.length, async (k) => (await once(k, 'close'))[0] as number | null);
  assert.deepEqual(exits, kids.map(() => 0));
  return said.map((s) => s.slice('ready'.length));
}
