// runCmd: run a shell command in its own process group; a timeout kills the whole group.
// Never throws. Returns { status, signal, timedOut, error, out, durationMs }.
// spawnSync's timeout only kills the shell, so a hung grandchild (node --test's per-file worker) can keep the
// pipes open; a detached group plus kill(-pid) is what makes a timeout a real stop.
// NODE_TEST_CONTEXT is removed from the child's env: when a CLI runs under node:test, a nested `node --test`
// that inherits it skips every file and exits 0, a vacuous GREEN that would fake survivors and baselines.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tellEnds } from './harness.ts';

const MAX_OUT = 1 << 20;
/** Kills one process, or with a minus in front its whole group. False when it had already ended. */
const kill = (pid: number): boolean => { try { return process.kill(pid, 'SIGKILL'); } catch { return false; } };
/** The process groups running now, so a run that is stopped can take them with it. */
const running = new Set<number>();
export const stopRunning = (): void => { for (const pid of running) kill(-pid); };
/** Stops every process of this user whose command line names this folder, which one run made for itself: what a test started
 *  outside its own group (a browser) and left behind. By its whole path: a run inside another's folder, or under another TMPDIR, may have
 *  the same last name. pgrep reads a pattern, so what stands before and after the path must be no part of a longer one. */
export function reapNaming(work: string): number {
  if (!/^\/(.*\/)?siso-[a-z]+-[A-Za-z0-9]{6,}$/.test(work)) throw new Error(`not a folder one run made for itself: ${work}`);
  const mine = process.geteuid === undefined ? [] : ['-u', String(process.geteuid())];
  const named = `(^|file://|[^A-Za-z0-9_./-])${work.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_.-]|$)`;
  const found = spawnSync('pgrep', [...mine, '-f', '--', named], { encoding: 'utf8' }).stdout ?? '';
  return found.split('\n').map(Number).filter((pid) => pid > 1 && pid !== process.pid && pid !== process.ppid && kill(pid)).length;
}
/** A run killed outright (SIGKILL, as a time limit does after a short grace) runs no `finally`: its copies and whatever its
 *  tests left running stay. So each run leaves its id in its folder, and the next run ends what a dead one left and removes
 *  its folder. A folder without that file, or whose run is still alive, or that may be another program's now, is never touched. */
const OWNER = /^owner-(\d+)$/;
/** Says that this process works in `work`, a folder it made with a name like `siso-ach-<six or more letters and digits>`. */
export const markOwner = (work: string): void => writeFileSync(join(work, `owner-${process.pid}`), '');
/** A folder in `root` for this run alone: the first free number, so a run by itself always works at the same path. mkdir fails when the
 *  folder is there, so two runs never share one. */
export function ownFolder(root: string, most = 100_000): string {
  for (let n = 0; n < most; n++) {
    const work = join(root, `siso-ach-${String(n).padStart(6, '0')}`);
    try { mkdirSync(work, { mode: 0o700 }); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      continue;
    }
    markOwner(work);
    return work;
  }
  throw new Error(`${root} holds ${String(most)} runs already`);
}
const alive = (pid: number): boolean => { try { return process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; } };
export function reapDeadRuns(root: string, remove: (dir: string) => void): string[] {
  const gone: string[] = [];
  let names: string[];
  try { names = readdirSync(root); } catch { return gone; }
  for (const name of names) {
    if (!/^siso-ach-[A-Za-z0-9]{6,}$/.test(name)) continue;
    let mark: string | undefined;
    try { mark = readdirSync(join(root, name)).find((f) => OWNER.test(f)); } catch { continue; }
    const pid = Number(OWNER.exec(mark ?? '')?.[1]);
    if (mark === undefined || pid <= 1 || pid === process.pid || alive(pid)) continue;
    // Of two runs that see the same dead one, only the first moves its file: by the second's turn this may be a living run's folder.
    try { renameSync(join(root, name, mark), join(root, name, 'taken')); } catch { continue; }
    reapNaming(join(root, name));
    remove(join(root, name));
    gone.push(name);
  }
  return gone;
}
/** Whether any process of this group is left. Until the last one ends, its number cannot be given to another program. */
const groupLeft = (pid: number): boolean => {
  try { return process.kill(-pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
};

export type RunResult = {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stoppedEarly?: boolean;
  readonly error: string | null;
  readonly out: string;
  readonly durationMs: number;
};
export type RunOptions = {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Asked after each piece of output; true ends the run there (`stoppedEarly`). */
  readonly stopWhen?: (out: string) => boolean;
};

const SHELL_META = /[;&|<>`$\n"'\\*?]/;
function spawnSpec(cmd: string): [string, string[]] {
  if (!SHELL_META.test(cmd)) {
    const parts = cmd.trim().split(/\s+/);
    if (parts[0] === 'node' && parts.length > 1) return [process.execPath, parts.slice(1)];
  }
  return ['/bin/sh', ['-c', cmd]]; // cmd: a repo-owned gate line, never request input
}

export function runCmd(
  cmd: string,
  { cwd = process.cwd(), env = process.env, timeoutMs = 120_000, stopWhen }: RunOptions = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = '';
    let timedOut = false;
    let stoppedEarly = false;
    let done = false;
    const finish = (r: Partial<RunResult>): void => {
      if (done) return;
      done = true;
      resolve({ status: null, signal: null, timedOut, ...(stoppedEarly ? { stoppedEarly: true } : {}), error: null, out, durationMs: Date.now() - t0, ...r });
    };
    const childEnv: NodeJS.ProcessEnv = { ...env };
    delete childEnv['NODE_TEST_CONTEXT'];
    let child: ChildProcess;
    try {
      const [bin, args] = spawnSpec(stopWhen ? cmd : tellEnds(cmd)); // one that stops at its first failure is never judged as a green
      child = spawn(bin, args, { cwd, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      finish({ error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (child.pid !== undefined) running.add(child.pid);
    let gone = false; // the whole group ended: its number may be another program's by now, so it is never signalled again
    const killGroup = (): void => {
      try { if (child.pid !== undefined && !gone) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };
    child.on('exit', () => {
      gone = child.pid === undefined || !groupLeft(child.pid);
      if (gone && child.pid !== undefined) running.delete(child.pid);
    });
    const add = (b: Buffer): void => {
      if (out.length < MAX_OUT) out += b.toString('utf8');
      if (stopWhen && !stoppedEarly && !timedOut && stopWhen(out)) {
        stoppedEarly = true;
        killGroup();
      }
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      // A descendant that started a new session may still hold the pipes after the group died.
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);
    child.on('error', (e: NodeJS.ErrnoException) => { clearTimeout(timer); finish({ error: e.code ?? e.message }); });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      if (child.pid !== undefined) running.delete(child.pid);
      killGroup(); // reap anything the command left running in its group
      finish({ status, signal });
    });
  });
}

export const tail = (s: string | null | undefined, n = 8): string => (s ?? '').trim().split('\n').slice(-n).join('\n');
/** A red run's first failing test (its TAP `not ok` line and error message), then the summary tail: counts alone name
 *  nothing (M-T07's baseline went red in a cert as "pass 10, fail 1" and no more). */
export function failTail(s: string | null | undefined): string {
  const lines = (s ?? '').trim().split('\n');
  const at = lines.findIndex((l) => /^\s*not ok \d+ - /.test(l));
  if (at < 0) return tail(s);
  const err = lines.findIndex((l, k) => k > at && /^\s*error: /.test(l));
  const depth = (l: string | undefined): number => (l ?? '').length - (l ?? '').trimStart().length;
  // The error key and its more-indented continuation (at most 5 lines), never the code/stack keys after it.
  const block = err < 0 || err > at + 8 ? [] : lines.slice(err + 1, err + 6);
  const more = block.findIndex((l) => depth(l) <= depth(lines[err]));
  const message = err < 0 || err > at + 8 ? [] : [lines[err] ?? '', ...(more < 0 ? block : block.slice(0, more))];
  return [lines[at]?.trim() ?? '', ...message.map((l) => l.trim()), tail(s)].join('\n');
}
