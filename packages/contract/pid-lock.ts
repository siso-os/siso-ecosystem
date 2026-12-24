// One process at a time, by a file that names its holder. The file is written beside `path` and linked into place, so it
// appears with the pid already inside. Made empty and filled a moment later, a second process read "nobody", removed it and
// went in too: two real deploys were both inside in 295 of 1,245 rounds (24 Dec 2026).
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { err, ok, type Parsed } from './brand.ts';

const codeOf = (e: unknown): string => (e instanceof Error && 'code' in e ? String(e.code) : '');

/** The pid a lock file names: null when there is no file, NaN when it names nobody. */
function holderOf(path: string): number | null {
  try { return Number.parseInt(readFileSync(path, 'utf8'), 10); } catch (e) {
    if (codeOf(e) === 'ENOENT') return null;
    throw e;
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return codeOf(e) === 'EPERM'; }
}

/** True when nothing was at `path` and it now names this process. */
function claim(path: string): boolean {
  const mine = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(mine, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    linkSync(mine, path);
    return true;
  } catch (e) {
    if (codeOf(e) === 'EEXIST') return false;
    throw e;
  } finally { rmSync(mine, { force: true }); }
}

/** Remove a dead holder's file. Two processes that both saw it dead could remove each other's new lock, so only the holder
 *  of `<path>.clearing` removes, and only after it reads the holder again. */
export function clearDead(path: string): string | null {
  const guard = `${path}.clearing`;
  if (!claim(guard)) {
    const other = holderOf(guard);
    return other === null || isAlive(other) ? null : `a process died while clearing ${path}; check none is running, then remove ${guard}`;
  }
  try {
    const now = holderOf(path);
    if (now !== null && !isAlive(now)) rmSync(path, { force: true });
  } finally { rmSync(guard, { force: true }); }
  return null;
}

const TRIES = 50;
/** Hold `path` until the returned release is called, or say who has it. It never waits for a live holder. */
export function takePidLock(path: string): Parsed<() => void> {
  try {
    for (let i = 0; i < TRIES; i++) {
      if (claim(path)) return ok(() => { rmSync(path, { force: true }); });
      const holder = holderOf(path);
      if (holder === null) continue; // released since: try again
      if (isAlive(holder)) return err(`pid ${holder} holds ${path}`);
      const stuck = clearDead(path);
      if (stuck !== null) return err(stuck);
    }
    return err(`${path} changed hands ${TRIES} times without being free`);
  } catch (e) { return err(`cannot take ${path}: ${e instanceof Error ? e.message : String(e)}`); }
}

const PAUSE_MS = 5;
/** Run `work` alone, trying `tries` times 5 ms apart while another process holds `path`; throws when it never comes free. */
export function withPidLock<T>(path: string, tries: number, work: () => T): T {
  let lock = takePidLock(path);
  for (let i = 1; i < tries && !lock.ok; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
    lock = takePidLock(path);
  }
  if (!lock.ok) throw new Error(lock.error);
  try { return work(); } finally { lock.value(); }
}
