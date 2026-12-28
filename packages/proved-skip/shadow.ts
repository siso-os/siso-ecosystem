// Shadow runs even on a hit, so it can catch a wrong skip. Only an explicit request may reuse a pass in place of a run.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isatty } from 'node:tty';
import { writeFileWhole } from '../contract/contract.api.ts';
import { holds } from './holds.core.ts';
import { changedMeanwhile, readTrace, sha256, stateOf } from './inputs.ts';
import type { RunShape } from './inputs.ts';
import { forget, keep, keptIn, notAdmitted, recordOf, stands, takeBack, toolchainOf } from './kept.ts';

export interface Shadow {
  /** True only when the command did not run. */
  readonly skipped: boolean;
  /** What a real skip would have done: `skip`, or `run` and why. */
  readonly would: 'skip' | 'run';
  readonly why: readonly string[];
  readonly exit: number;
  /** It would have been skipped, and it went red. */
  readonly wrong: boolean;
  /** The proved program and its plain-code twin said different things: one of the two is broken, and nothing may be skipped. */
  readonly apart: boolean;
  /** Why this run is not kept as a pass; empty when it is. */
  readonly lost: readonly string[];
  readonly ms: number;
  /** In a cage: the process numbers it was told, and how many inputs of each kind it has. */
  readonly numbers: readonly string[];
  readonly kinds: Readonly<Record<string, number>>;
  /** The name its pass is kept under. */
  readonly key: string;
}
/** The exit code of the shadow: the command's own, but red where the proved program and the plain code differ. */
export const exitOf = ({ exit, apart }: Pick<Shadow, 'exit' | 'apart'>): number => exit === 0 && apart ? 1 : exit;
/** The first three, and how many more there are. */
export const few = (xs: readonly string[]): string => xs.slice(0, 3).join('; ') + (xs.length > 3 ? ` and ${String(xs.length - 3)} more` : '');

const HERE = import.meta.dirname;
const bytes = (hex: string): Uint8Array => Buffer.from(hex, 'hex');

/** The recorder, built once for its source; null where it cannot be (it needs Linux and gcc). */
export function recorderIn(store: string): string | null {
  if (process.platform !== 'linux') return null;
  const source = join(HERE, 'recorder.c'), dir = join(store, sha256(readFileSync(source)).slice(0, 16));
  const bin = join(dir, 'ftrace'); // siso-test knows a tracer by this name, and runs its test untraced
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const made = `${bin}.${String(process.pid)}`;
  if (spawnSync('gcc', ['-O2', '-o', made, source]).status !== 0) return null;
  renameSync(made, bin);
  return bin;
}

/** The hook that every recorded node loads first, its types taken off once and kept, so that no recorded node does that work. */
function readyIn(store: string): string {
  const source = readFileSync(new URL('./ready.ts', import.meta.url), 'utf8'), file = join(store, sha256(source).slice(0, 16), 'ready.mjs');
  if (existsSync(file)) return file;
  const warn: unknown = Reflect.get(process, 'emitWarning');
  Reflect.set(process, 'emitWarning', () => {}); // node calls the function below experimental, on standard error
  try { writeFileWhole(file, stripTypeScriptTypes(source)); } finally { Reflect.set(process, 'emitWarning', warn); }
  return file;
}

/** The proved program (core/), as Rattle built it; null on a machine that it does not run on. It alone may say skip. */
export const provedHere = (): string | null => process.platform === 'linux' && process.arch === 'x64' ? join(HERE, 'core', 'holds-linux-x64') : null;
/** Its answer to one question, or null when it gave none. */
export function provedSays(program: string, kept: Uint8Array, now: Uint8Array): boolean | null {
  const sized = [kept, now].flatMap((b) => { const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return [n, b]; });
  const { status, stdout } = spawnSync(program, [], { input: Buffer.concat(sized), encoding: 'utf8', timeout: 10_000 });
  return status !== 0 ? null : stdout === '1\n' ? true : stdout === '0\n' ? false : null;
}

/** What standard output or error is: many programs do something else on a terminal than into a file or a pipe. */
function kindOfOut(fd: 1 | 2): string {
  const s = fstatSync(fd);
  return isatty(fd) ? 'terminal' : s.isFile() ? 'file' : s.isFIFO() || s.isSocket() ? 'pipe' : 'other';
}

/** What a command takes over from whoever starts it, besides its words and its environment. No call of its own shows it, so it is part of the name
 *  a pass is kept under. Two limits are left out: Linux works them out from the memory of the machine. */
function takenOver(): string[] {
  const lines = (p: string, which: RegExp): string[] => existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter((l) => which.test(l)) : [];
  return [process.umask().toString(8), ...lines('/proc/self/status', /^(Uid|Gid|Groups|CapEff):/),
    ...lines('/proc/self/limits', /^Max (?!processes|pending signals)/)];
}

/** What says that this is no cage (cage/cage.sh); empty when it is one. What `sealed` leaves out of a run's inputs may only be left out in there. */
export function notACage(): string[] {
  const text = (p: string): string => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
  const own = ['/tmp', '/var/tmp', '/run', '/dev/shm'], mounts = text('/proc/self/mountinfo').split('\n').map((l) => l.split(' ')).filter((w) => w.length > 6);
  const cards = text('/proc/net/dev').split('\n').flatMap((l) => /^\s*([^\s:]+):/.exec(l)?.[1] ?? []);
  // What stood at such a path before is still in the list, under the one that is seen there: told apart by the device a look at the path finds.
  const device = (d: string): string => { const { dev } = statSync(d); return `${String(dev >> 8 & 0xfff)}:${String(dev & 0xff | dev >> 12 & 0xfff00)}`; };
  const seen = new Map(own.flatMap((d) =>
    mounts.filter((w) => w[4] === d && w[2] === device(d) && w[w.indexOf('-') + 1] === 'tmpfs').map((w) => [d, w[0]] as const)));
  return [
    ...(text('/proc/1/comm').trim() === 'bwrap' ? [] : ['the first process is not bwrap']),
    ...(cards.join() === 'lo' ? [] : [`network: ${cards.join()}`]),
    ...own.filter((d) => !seen.has(d)).map((d) => `${d} is not its own`),
    ...mounts.filter((w) => [...seen.values()].includes(w[1])).map((w) => `${w[4] ?? ''} comes from outside`),
    ...own.flatMap((d) => {
      try { return readdirSync(d).filter((f) => f !== 'node-cache').map((f) => `${d}/${f} was there before`); } catch { return [`${d} cannot be read`]; }
    })];
}

/** The tree when writes go to a layer over it (cage.sh), and where it is seen as it was. */
function layered(tree: string): { at: string; was: string } | undefined {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((l) => l.split(' '));
  const kind = (w: readonly string[]): string => w[w.indexOf('-') + 1] ?? '';
  const over = mounts.findLast((w) => w[4] === tree), was = mounts.findLast((w) => w[4] === '/mnt/was');
  if (over === undefined || was === undefined || kind(over) !== 'overlay' || kind(was) === 'overlay' || was[5]?.split(',')[0] !== 'ro') return undefined;
  return { at: tree, was: '/mnt/was' };
}

/** Runs `command` in the working directory with `env` (all of it is an input) and says what a skip would have done.
 *  Only apply a hit in the real world, with the shipped program. Certification and substitute programs always run the command.
 *  It is given an empty standard input: what came in there would be an input that no one could ask for again.
 *  `world` is '' for the real clock and real random bytes, or <second>-<seed>: then both are fixed (recorder.c), and a pass holds in that world only.
 *  There a run may look at how long it took, so its pass answers `skip` only once it was green in the sped-up worlds too (worlds.ts).
 *  `cage` is '' outside one, or <first process number>-<us>-<us>: how far the elapsed time and the date go on at each look (ready.ts). */
export function shadow(store: string, recorder: string, command: readonly string[], env: Readonly<Record<string, string | undefined>>,
  program: string | null = provedHere(), world = '', cage = '', mode: 'shadow' | 'apply' = 'shadow'): Shadow {
  if (world !== '' && !/^\d{1,10}-.+$/.test(world)) throw new Error(`a world is <second>-<seed>, not ${world}`);
  if (cage !== '') {
    if (world === '' || !/^\d{3,6}-\d+-\d+$/.test(cage)) throw new Error(`a cage is <number>-<us>-<us>, in a world, not ${cage}`);
    const open = notACage();
    if (open.length > 0) throw new Error(`this is no cage: ${few(open)}`);
  }
  const layer = cage === '' ? undefined : layered(process.cwd());
  if (cage !== '' && layer === undefined) throw new Error('this is no cage: what is written in the tree stays there');
  const options = `--require=${readyIn(store)} ${env['NODE_OPTIONS'] ?? ''}`.trim();
  const run: RunShape = { sealed: cage !== '', ...(layer === undefined ? {} : { tree: { ...layer, start: Date.now() } }), world: world !== '',
    command: [process.cwd(), kindOfOut(1), kindOfOut(2), ...command], env: { ...env, NODE_OPTIONS: options } };
  // What was kept by another version of these files answers nothing.
  const rule = ['shadow.ts', 'recorder.c', 'inputs.ts', 'ready.ts', 'kept.ts', 'worlds.ts', 'worlds.core.ts', 'holds.core.ts',
    'core/src/main.rt', 'cage/cage.sh', 'cage/libdw.c', 'cage/meminfo',
    '../formal/cache-invalidation-core/holds.bin'].map((f) => sha256(readFileSync(join(HERE, f)))).join('');
  const key = sha256(JSON.stringify([rule, world, cage, takenOver(), run.command])), kept = keptIn(store, key);
  const by = { rule: sha256(rule), toolchain: toolchainOf(recorder) }, why: string[] = [];
  let apart = false, verified = false;
  if (kept === null) why.push('no pass is kept');
  else {
    const now = recordOf(true, kept.inputs, kept.inputs.map((i) => stateOf(i, run)));
    const ask = [bytes(kept.record), bytes(now)] as const, plain = holds(...ask), proved = program === null ? null : provedSays(program, ...ask);
    apart = proved !== null && proved !== plain;
    if (apart) why.push(`the proved program says ${proved === true ? 'skip' : 'run'} and the plain code does not`);
    else if (plain && proved === null) why.push('the proved program gave no answer');
    else if (!plain) {
      const row = (r: string, i: number): string => r.slice(2 + i * 128, 130 + i * 128);
      why.push(...kept.inputs.filter((_, i) => row(now, i) !== row(kept.record, i)).map((i) => i.join(' ')));
      if (why.length === 0) why.push('the kept record is not whole');
    } else if (!stands(kept, now, by)) why.push('kept by another rule or toolchain');
    else {
      if (world !== '') why.push(...notAdmitted(store, key, kept, run));
      verified = why.length === 0;
    }
  }
  const report = (said: Shadow): Shadow => {
    appendFileSync(join(store, 'said.jsonl'), `${JSON.stringify({ command, world, cage, ...said, why: why.slice(0, 40), lost: said.lost.slice(0, 40) })}\n`);
    return said;
  };
  const would = verified ? 'skip' : 'run';
  if (mode === 'apply' && verified && world === '' && program !== null && program === provedHere()) {
    return report({ skipped: true, would, why, exit: 0, wrong: false, apart, lost: [], ms: 0, numbers: [], kinds: {}, key });
  }
  const tmp = mkdtempSync(join(tmpdir(), 'proved-skip-')), trace = join(tmp, 'trace'), start = performance.now();
  const given = { ...run.env, REC_WORLD: world === '' ? undefined : world, REC_CAGE: cage === '' ? undefined : cage };
  const done = spawnSync(recorder, [trace, ...command], { env: given, stdio: ['ignore', 'inherit', 'inherit'] });
  const ms = Math.round(performance.now() - start), exit = done.status ?? 1;
  const seen = readTrace(existsSync(trace) ? readFileSync(trace, 'utf8') : '!\t-\tno trace', run);
  const states = seen.inputs.map((i) => run.sealed && i[0] === 'A' && seen.made.has(i[1]) ? '-' : stateOf(i, run));
  rmSync(tmp, { recursive: true, force: true });
  const lost = [...seen.lost,
    ...changedMeanwhile(seen, run).map((p) => `changed while it ran: ${p}`),
    ...seen.inputs.filter((_, i) => states[i] === null).map((i) => `could not be read: ${i.join(' ')}`)];
  if (exit !== 0) lost.push(`it ended with ${String(exit)}`);
  if (apart) lost.push('the proved program and the plain code differ');
  if (lost.length === 0) keep(store, key, seen.inputs, states, by);
  else if (world === '') forget(store, key); // A red or incomplete shadow must retire the old pass even without a world admission.
  const kinds: Record<string, number> = {};
  for (const [kind] of seen.inputs) kinds[kind] = (kinds[kind] ?? 0) + 1;
  const wrong = would === 'skip' && exit !== 0;
  if (wrong) takeBack(store, key); // what that pass rested on was not all seen
  return report({ skipped: false, would, why, exit, wrong, apart, lost, ms, numbers: seen.numbers, kinds, key });
}
