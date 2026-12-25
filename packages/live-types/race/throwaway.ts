// Every folder these races delete and every process they kill goes through here, and each is looked at first: one slip in a race's own
// arithmetic about paths once made its delete reach for the temp folder itself. A caller hands over what it got, never what it worked out.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { run } from './race.api.ts';

const made = new Set<string>();
/** A new folder in the temp folder, by its real path. Only what this gave can be cleared. */
export function throwaway(name: 'lint-race-' | 'live-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)));
  made.add(dir);
  return dir;
}

function wipe(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch {
    // Something in it is shut.
    spawnSync('chmod', ['-R', 'u+rwX', dir]);
    rmSync(dir, { recursive: true, force: true });
  }
}
/** Deletes a folder that `throwaway` gave, and refuses any other: by what the path really is, before anything is touched. */
export function clear(dir: string, del: (dir: string) => void = wipe): void {
  const refuse = (why: string): never => { throw new Error(`refused to delete ${JSON.stringify(dir)}: ${why}`); };
  if (!isAbsolute(dir)) refuse('it is no whole path');
  if (realpathSync(dir) !== dir) refuse('it leads elsewhere');
  if (dirname(dir) !== realpathSync(tmpdir())) refuse('it is not directly inside the temp folder');
  if (!/^(?:lint-race|live)-\w{6}$/.test(basename(dir))) refuse('it has no name of ours');
  if (!made.has(dir)) refuse('this run did not make it');
  made.delete(dir);
  del(dir);
}

/** Deletes a file or folder inside `tree`, never the tree. */
export function removeIn(tree: string, f: string, del = (path: string): void => { rmSync(path, { recursive: true }); }): void {
  const path = resolve(tree, f), way = relative(tree, path), out = way === '' || way === '..' || way.startsWith(`..${sep}`);
  if (!isAbsolute(tree) || out) throw new Error(`refused to delete ${JSON.stringify(f)} in ${JSON.stringify(tree)}`);
  del(path);
}

/** The resident programs started as `<command>`, which has to hold a whole path: a word alone would name other people's programs. */
export async function residentsOf(command: string): Promise<number[]> {
  if (!/(?:^|\s)\/[^\s/]+\/\S+/.test(command)) throw new Error(`refused to look for ${JSON.stringify(command)}: it holds no whole path`);
  return (await run('pgrep', ['-f', command], '/')).out.split('\n').map(Number).filter((pid) => pid > 1);
}
/** Kills one process. 0 is this whole group and -1 is everything, so neither they nor a pid that is missing get through. */
export function end(pid: number | undefined, kill = (one: number, signal: 'SIGKILL'): void => { process.kill(one, signal); }): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) throw new Error(`refused to kill ${String(pid)}`);
  kill(pid, 'SIGKILL');
}
