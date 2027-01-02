// The door's steps about memory and quiet, with everything outside this file asked of a Resident.
import type { Run } from './race.api.ts';
import { CANNOT } from './two-trees.ts';

export interface Resident {
  readonly ask: (more: NodeJS.ProcessEnv) => Promise<Run>; readonly same: (name: string, tree: string) => Promise<void>;
  readonly check: (ok: boolean, line: string) => void; readonly told: (name: string, r: Run) => string;
  /** A word to the program (`status`, `stop`), and whether it ends in the time it has. */
  readonly say: (verb: string) => Promise<string>; readonly ended: () => Promise<boolean>; readonly sleep: (ms: number) => Promise<unknown>;
}

/** Asked with `more`, it answers or says that it cannot, and then it ends by itself. */
export async function ends(d: Resident, name: string, more: NodeJS.ProcessEnv): Promise<void> {
  const r = await d.ask(more);
  d.check([0, CANNOT].includes(r.code ?? -1) && await d.ended(), d.told(name, r));
}

/** On a machine short of memory both trees are still answered, and soon only the last one is held. */
export async function shortOfMemory(d: Resident, tree: string, second: string): Promise<void> {
  await d.ask({ LIVE_PRESSED: '2', LIVE_PRESSED_S: '3' });
  for (const when of ['on a machine short of memory', 'and asked again']) {
    await d.same(`${when}: tree 1`, tree);
    await d.same(`${when}: tree 2`, second);
  }
  const holds = async (): Promise<number> => (await d.say('status')).split('\n').filter((l) => / files, /.test(l)).length;
  let held = await holds();
  for (let i = 0; i < 30 && held > 1; i++) { await d.sleep(300); held = await holds(); }
  d.check(held < 2, `a moment later it holds only the last one: ${held}`);
  await d.say('stop');
  await d.ended();
}
