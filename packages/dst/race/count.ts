// How much work one run of a program is. A Mac's processor counts instructions for any program, no root needed, and the count
// hardly moves when forty agents share the machine. Measured 24 Dec 2026 at a load of 38 to 60 on 10 cores: the same program's
// seconds spread by 20 to 29%, its instructions by 1 to 2%; asked which of two programs did 1% more, one run each, the clock
// was right 12 times of 20 and the count 20 of 20. Most cloud machines close the counter: then it is processor time, and it says so.
import { spawn } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { field } from '../../contract/contract.api.ts';

export interface Cost {
  /** null when this machine does not count them. A program's own only: what it starts is in cpuMs, not here. */
  readonly instructions: number | null;
  readonly cpuMs: number;
  readonly wallMs: number;
  readonly peakMb: number | null;
}
export interface Ran { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly cost: Cost }
export interface RunOptions { readonly cwd: string; readonly env?: NodeJS.ProcessEnv; readonly input?: string; readonly limitMs?: number }

const num = (note: string, re: RegExp): number | null => { const m = re.exec(note); return m?.[1] === undefined ? null : Number(m[1]); };

/** Reads what `/usr/bin/time -l` (Mac) or bash's `time` (Linux) wrote. */
export function readCost(note: string, wallMs: number): Cost {
  const user = num(note, /([\d.]+) user/), sys = num(note, /([\d.]+) sys/);
  if (user === null || sys === null) throw new Error(`race: the stopwatch wrote no processor time: ${JSON.stringify(note.slice(-200))}`);
  const peak = num(note, /(\d+)\s+maximum resident set size/);
  return { instructions: num(note, /(\d+)\s+instructions retired/), cpuMs: (user + sys) * 1000, wallMs, peakMb: peak === null ? null : peak / 2 ** 20 };
}

const MAC = process.platform === 'darwin';
const STOPWATCH: readonly string[] = MAC ? ['/usr/bin/time', '-l'] : ['bash', '-c', 'TIMEFORMAT="race-cost %3R real %3U user %3S sys"; time "$@"', 'race'];
/** The stopwatch speaks last, on the program's own error output. Asked to write a file (`-o`), it leaves that file open in the program
 *  it times, and a program can tell: on 24 Dec 2026 a warm-start client saw it and quietly did its work the slow way. */
function part(err: string): readonly [string, string] {
  const from = MAC ? [...err.matchAll(/[ \d.]{12} real +[\d.]+ user +[\d.]+ sys\n/g)].at(-1)?.index ?? -1 : err.lastIndexOf('race-cost ');
  return from < 0 ? [err, ''] : [err.slice(0, from), err.slice(from)];
}

/** Ends a program started `detached`, and all that it started. A group that has just ended answers ESRCH, or EPERM on a Mac. */
export function endGroup(pid: number | undefined, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (pid === undefined) return;
  try { process.kill(-pid, signal); } catch (e) { if (field(e, 'code') !== 'ESRCH' && field(e, 'code') !== 'EPERM') throw e; }
}

/** Is any of that group still there? One that is gone answers ESRCH, one that is dead but not yet cleared away EPERM on a Mac. */
export function groupLives(pid: number | undefined): boolean {
  try { return process.kill(-(pid ?? NaN), 0); } catch (e) { return field(e, 'code') === 'EPERM'; }
}

/** Runs one program to its end and says what it cost. Its output is read whole; a run past the limit is killed and has no code. */
export async function run(cmd: readonly string[], opts: RunOptions): Promise<Ran> {
  const t0 = performance.now(), [first = '', ...rest] = [...STOPWATCH, ...cmd];
  const child = spawn(first, rest, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: 'pipe', detached: true });
  const ended = new Promise<number | null>((done, fail) => { child.once('close', done).once('error', fail); });
  let late = false;
  // The whole group: the stopwatch passes no signal on to the program it times.
  const alarm = setTimeout(() => { late = true; endGroup(child.pid, 'SIGKILL'); }, opts.limitMs ?? 120_000);
  child.stdin.on('error', () => undefined).end(opts.input ?? '');
  const [stdout, told, code] = await Promise.all([text(child.stdout), text(child.stderr), ended]).finally(() => { clearTimeout(alarm); });
  const wallMs = performance.now() - t0, [stderr, note] = part(told);
  if (late || code === null) return { code: null, stdout, stderr, cost: { instructions: null, cpuMs: wallMs, wallMs, peakMb: null } };
  return { code, stdout, stderr, cost: readCost(note, wallMs) };
}

/** False when the counter missed work. It counts one program and not those it starts, while processor time has them all: on 24 Dec 2026
 *  `bun test --parallel` came out at 0.1 G instructions and 9.7 s of processor. No program does under a million a millisecond by itself. */
export const sawAll = (c: Cost): boolean => c.instructions !== null && (c.cpuMs < 50 || c.instructions / c.cpuMs >= 1_000_000);

/** The number a race is decided on: instructions when every contender's were all seen, else processor time. */
export const work = (c: Cost, counted: boolean): number => (counted && c.instructions !== null ? c.instructions : c.cpuMs);
