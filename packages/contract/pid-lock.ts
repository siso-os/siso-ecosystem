// One process at a time, by a file that names its holder. The file is written beside `path` and linked into place, so it
// appears with the pid already inside. Made empty and filled a moment later, a second process read "nobody", removed it and
// went in too: two real deploys were both inside in 295 of 1,245 rounds (24 Dec 2026).
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { err, ok, type Parsed } from './brand.ts';

const is = (e: unknown, code: string): boolean => e instanceof Error && 'code' in e && e.code === code;
const drop = (path: string): void => { rmSync(path, { force: true }); };

/** The pid a lock file names: null when there is no file, NaN when it names nobody. */
function holderOf(path: string): number | null {
  try { return Number(String(readFileSync(path))); } catch (e) {
    if (is(e, 'ENOENT')) return null;
    throw e;
  }
}

const defaultSignal = (p: number, s: 0): void => { process.kill(p, s); };

export function isPidAlive(pid: number, signal: (p: number, s: 0) => void = defaultSignal): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { signal(pid, 0); return true; } catch (e) { return is(e, 'EPERM'); }
}

const isAlive = isPidAlive;

/** True when nothing was at `path` and it now names this process. */
function claim(path: string): boolean {
  const mine = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try { writeFileSync(mine, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    linkSync(mine, path);
    return true;
  } catch (e) {
    if (is(e, 'EEXIST')) return false;
    throw e;
  } finally { drop(mine); }
}

/** Remove a dead holder's file. Two processes that both saw it dead could remove each other's new lock, so only the holder
 *  of `<path>.clearing` removes, and only after it reads the holder again. */
export function clearDead(path: string): string | null {
  const guard = `${path}.clearing`;
  if (!claim(guard)) {
    const other = holderOf(guard);
    return other === null || isAlive(other) ? null : `a process died while clearing ${path}; check none is running, then remove ${guard}`;
  }
  try { const now = holderOf(path);
    if (now !== null && !isAlive(now)) drop(path);
  } finally { drop(guard); }
  return null;
}

const TRIES = 50;
function take(path: string): Parsed<() => void> {
  let tried = 0;
  do {
    if (claim(path)) return ok(() => { drop(path); });
    const holder = holderOf(path);
    if (holder === null) continue; // released since: try again
    if (isAlive(holder)) return err(`pid ${holder} holds ${path}`);
    const stuck = clearDead(path);
    if (stuck !== null) return err(stuck);
  } while (++tried < TRIES);
  return err(`${path} changed hands ${tried} times without being free`);
}

/** Hold `path` until the returned release is called, or say who has it. It never waits for a live holder. */
export function takePidLock(path: string): Parsed<() => void> {
  try { return take(path); } catch (e) { return err(`cannot take ${path}: ${String(e)}`); }
}

const PAUSE_MS = 5;
/** Run `work` alone, trying `tries` times 5 ms apart while another process holds `path`; throws when it never comes free. */
export function withPidLock<T>(path: string, tries: number, work: () => T): T {
  let tried = 1, lock = takePidLock(path);
  while (!lock.ok && tried < tries) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
    lock = takePidLock(path);
    tried++;
  }
  if (!lock.ok) throw new Error(`${lock.error} (tried ${tried} times)`);
  try { return work(); } finally { lock.value(); }
}
