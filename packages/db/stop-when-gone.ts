// A killed test runs no clean-up, and pg_ctl puts the server in a session of its own: nothing else stops it, and each one left
// behind holds a shared-memory slot. A Mac has 32 of them. Once they are gone, no test on the machine can start a server.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const STOP = 'cat >/dev/null; "$0" -D "$1" -m immediate -w stop 2>/dev/null; rm -rf "$2"';

/** Stops the throwaway server in `data` and deletes `root` once this process is gone, however it went. */
export function stopWhenGone(bin: string, data: string, root: string): void {
  // The watcher waits for the end of a pipe that only this process holds. The kernel closes it when the process dies.
  // It keeps our stderr open until it is done, so whoever waits for our output to end waits for the clean-up too.
  spawn('/bin/sh', ['-c', STOP, join(bin, 'pg_ctl'), data, root], { detached: true, stdio: ['pipe', 'ignore', 'inherit'] }).unref();
}

/** Deletes `dir` once this process is gone, even when it was killed and ran no clean-up of its own. */
export function removeWhenGone(dir: string): void {
  spawn('/bin/sh', ['-c', 'cat >/dev/null; rm -rf "$0"', dir], { detached: true, stdio: ['pipe', 'ignore', 'inherit'] }).unref();
}
