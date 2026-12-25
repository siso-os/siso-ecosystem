// What a recorded run took from outside itself, and what those things are now. The recorder (recorder.c) writes the trace; this reads it.
// Anything here that cannot be asked again (the wall clock, random bytes, another machine) makes the run one that is never skipped.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { availableParallelism, hostname, machine, networkInterfaces, release, totalmem, type as osType, version } from 'node:os';
import { dirname, resolve } from 'node:path';

export type Input = readonly [kind: string, name: string];
export interface Recorded {
  readonly inputs: readonly Input[];
  readonly lost: readonly string[];
  /** Each path as it was when the run first met it: "-" or type:mode:size:mtime:ctime:inode. */
  readonly met: ReadonlyMap<string, string>;
  /** In a cage: each process number a program asked for, and which program. Two runs that hold the same ones gave it the same answers. */
  readonly numbers: readonly string[];
  /** What was not there until the run made it. In a cage that is gone with the run, so what the next one meets is that it is not there. */
  readonly made: ReadonlySet<string>;
}
export interface RunShape {
  /** It ran alone: its own empty /tmp, /var/tmp, /run and /dev/shm, its own process list, no network but its own loopback (seal.sh). */
  readonly sealed: boolean;
  /** There the run's writes go to a layer over the tree. `was` is where the tree under it is seen, `start` when the run began (ms, the real clock). */
  readonly tree?: { readonly at: string; readonly was: string; readonly start: number };
  /** The clock and random bytes were fixed, and so the dates of what the run made (recorder.c). */
  readonly world: boolean;
  /** The whole environment it was given, and its command: both are inputs. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly command: readonly string[];
}
export const sha256 = (b: string | Uint8Array): string => createHash('sha256').update(b).digest('hex');
const under = (p: string, d: string): boolean => p === d || p.startsWith(d === '/' ? d : `${d}/`);

/** What this very run is, or a device that holds no state. ASSUMED not to matter; named here and nowhere else. */
const ASSUMED: readonly RegExp[] = [
  /^\/proc\/(\d+|self|thread-self)(\/|$)/,
  /^\/dev\/(null|zero|full|u?random|tty|ptmx|pts(\/.*)?|fd(\/.*)?|std(in|out|err)|shm)$/];

export function readTrace(text: string, run: RunShape): Recorded {
  const inputs = new Map<string, Input>(), lost = new Set<string>(), own = new Set<string>(), listens = new Set<string>();
  const met = new Map<string, string>(), numbers: string[] = [];
  const add = (kind: string, name: string): void => { inputs.set(`${kind}\t${name}`, [kind, name]); };
  const mine = (p: string): boolean => { for (let d = p; d !== '/'; d = dirname(d)) if (own.has(d)) return true; return false; };
  const empty = run.sealed ? ['/tmp', '/var/tmp', '/run', '/dev/shm'] : [];
  for (const line of text.split('\n')) {
    const [kind = '', state = '', name] = line.split('\t');
    if (name === undefined || 'UCGRZY'.includes(kind)) continue;
    if (kind === '!') { lost.add(name); continue; }
    if (kind === 'Q') { numbers.push(name); if (!run.sealed) lost.add(`reads the process number in ${name}`); continue; }
    if (kind === 'T') { lost.add(`reads the ${name.replace(/^(process number|\S+) /, '$1 in ')}`); continue; }
    if (kind === 'H') { add('H', name); continue; }
    if (kind === 'B') { listens.add(name); add('H', 'loopback'); continue; }
    if (kind === 'P') { add('H', 'loopback'); if (!run.sealed && !listens.has(name)) lost.add(`a server not its own: port ${name}`); continue; }
    if (kind === 'N') { if (!run.sealed) lost.add(`another machine: ${name}`); continue; }
    const p = resolve(name);
    if (/^\/dev\/u?random$/.test(p)) { lost.add('reads random bytes from /dev'); continue; }
    if (ASSUMED.some((r) => r.test(p)) || empty.some((d) => under(p, d)) || (run.sealed && kind === 'D' && p === '/proc')) continue;
    if (mine(p)) { if (kind === 'M' && !run.world) lost.add(`reads the clock by the times of its own file ${p}`); continue; }
    if (kind === 'W') {
      if (state === '-') { add('A', p); own.add(p); met.set(`A\t${p}`, '-'); } else lost.add(`changes what was there before: ${p}`);
      continue;
    }
    if (kind === 'K') { if (state === '-') add('A', p); else lost.add(`a server not its own: ${p}`); continue; }
    add(kind, p);
    if (kind !== 'M') met.set(`${kind}\t${p}`, state);
  }
  for (const k of Object.keys(run.env).toSorted()) add('V', k);
  add('V', 'the command');
  add('V', 'the names'); // a variable that is new now was not there to be written down then
  return { inputs: [...inputs.values()], lost: [...lost], met, numbers, made: own };
}

const kindOf = (s: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): string =>
  s.isFile() ? 'f' : s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : 'o';
const realOf = (p: string): string => { const r = realpathSync(p); return r === p ? '' : `>${r}`; };
const text = (p: string): string => { try { return readFileSync(p, 'utf8'); } catch { return '-'; } };
function host(name: string): string | null {
  if (name === 'cpus') return String(availableParallelism());
  if (name === 'memory') return String(totalmem());
  if (name === 'uname') return [osType(), hostname(), release(), version(), machine()].join(' ');
  if (name === 'loopback') return JSON.stringify((networkInterfaces()['lo'] ?? []).map((a) => a.address));
  if (name === 'network') return JSON.stringify([networkInterfaces(), text('/proc/net/dev').replace(/:.*/g, ''),
    text('/proc/net/route'), text('/proc/net/ipv6_route')]);
  return null;
}
/** Where to look for what the next run will meet there: in a cage the tree as it was, without what this run wrote. */
const before = (p: string, { tree }: RunShape): string => tree !== undefined && under(p, tree.at) ? tree.was + p.slice(tree.at.length) : p;
/** The state of one input now: all that the call could have learned. null when it cannot be read; then the run is not skipped. */
export function stateOf([kind, name]: Input, run: RunShape): string | null {
  const p = kind === 'H' || kind === 'V' ? name : before(name, run);
  if (kind === 'H') return host(p);
  if (kind === 'V' && p === 'the command') return JSON.stringify(run.command);
  if (kind === 'V' && p === 'the names') return JSON.stringify(Object.keys(run.env).filter((k) => run.env[k] !== undefined).toSorted());
  if (kind === 'V') return `=${run.env[p] ?? ''}`;
  try {
    const s: Stats | undefined = (kind === 'L' ? lstatSync : statSync)(p, { throwIfNoEntry: false });
    if (s === undefined) return '-';
    const m = `${kindOf(s)}${(s.mode & 0o7777).toString(8)}:${s.uid}:${s.gid}`;
    // There recorder.c shows no other date of it, and its inode number is taken not to matter.
    if (kind === 'M' && run.sealed) return `${m}:${s.size}:${s.mtimeMs}:${s.nlink}`;
    if (kind === 'M') return `${m}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}:${s.nlink}`;
    if (kind === 'L') return s.isSymbolicLink() ? `l>${readlinkSync(p)}` : s.isFile() ? `${m}:${s.size}` : m;
    if (kind === 'A') return m + realOf(p);
    if (kind === 'S') return (s.isFile() ? `${m}:${s.size}` : m) + realOf(p);
    if (s.isDirectory()) return `${m}:${sha256(readdirSync(p, { withFileTypes: true }).map((e) => `${e.name}\0${kindOf(e)}`).toSorted().join('\n'))}`;
    return (s.isFile() ? `${m}:${sha256(readFileSync(p))}` : m) + realOf(p);
  } catch { return null; }
}
/** What another program changed while the run was going. The states are asked after it, so such a run may have passed on something older.
 *  Ask this after the states. A path the run itself made is not its input, and is not here. */
export function changedMeanwhile(run: Recorded, shape?: RunShape): string[] {
  const out: string[] = [], timed = new Set(run.inputs.filter(([kind]) => kind === 'M').map(([, p]) => p));
  for (const [kind, p] of run.inputs) {
    const then = run.met.get(`${kind}\t${p}`);
    // In a cage nobody else is there to make or mount anything, and the date of /proc/mounts is the moment of the look.
    if (then === undefined || (shape?.sealed === true && ((kind === 'A' && run.made.has(p)) || p === '/proc/mounts'))) continue;
    if (shape?.tree !== undefined && under(p, shape.tree.at)) {
      // The run cannot write there: whatever changed under it since it began was another program. No one can set this date back.
      let touched: boolean;
      try {
        const own = lstatSync(before(p, shape), { throwIfNoEntry: false }), s = kind === 'L' ? own : statSync(before(p, shape), { throwIfNoEntry: false });
        touched = (then === '-') !== (s === undefined) || Math.max(own?.ctimeMs ?? 0, s?.ctimeMs ?? 0) > shape.tree.start - 20;
      } catch { touched = true; } // it cannot be told
      if (touched) out.push(p);
      continue;
    }
    let now = '-';
    try {
      const s = (kind === 'L' ? lstatSync : statSync)(p, { throwIfNoEntry: false, bigint: true });
      const at = (ns: bigint): string => `${String(ns / 1_000_000_000n)}.${String(ns % 1_000_000_000n).padStart(9, '0')}`;
      const mode = Number(s?.mode ?? 0);
      if (s !== undefined) now = [(mode >> 12).toString(16), (mode & 0o7777).toString(8), s.size, at(s.mtimeNs), at(s.ctimeNs), s.ino].join(':');
    } catch { now = '?'; }
    // Of what was only asked about, that it is there, its kind, mode and (a file) size count; of what was read or listed, everything.
    const cut = (x: string): string => 'OXID'.includes(kind) || timed.has(p) ? x : x.split(':').slice(0, x.startsWith('8:') ? 3 : 2).join(':');
    if (cut(then) !== cut(now)) out.push(p);
  }
  return out;
}
