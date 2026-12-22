// A killed test runs no clean-up, and pg_ctl puts the server in a session of its own: nothing else stops it, and each one left
// behind holds a shared-memory slot. A Mac has 32 of them. Once they are gone, no test on the machine can start a server.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const STOP = 'cat >/dev/null; "$0" -D "$1" -m immediate -w stop; rm -rf "$2"';

/** Stops the throwaway server in `data` and deletes `root` once this process is gone, however it went. */
export function stopWhenGone(bin: string, data: string, root: string): void {
  // The watcher waits for the end of a pipe that only this process holds. The kernel closes it when the process dies.
  spawn('/bin/sh', ['-c', STOP, join(bin, 'pg_ctl'), data, root], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] }).unref();
}
