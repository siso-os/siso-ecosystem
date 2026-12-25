// Loaded in front of a program by everyStop's `life.node`: counts what it does outside itself and breaks it where the plan says.
// Reads are not acts: a stop after a read leaves what the stop before it left. It does not see a write through an open file, a
// stream or a callback of node:fs, nor what the programs it runs do inside: for those hand in a port with `life.on`.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
interface PlanBreak { readonly at: number; readonly how: string; readonly verb?: string }
interface ChildPlan { readonly log: string; readonly from: number; readonly plan: readonly PlanBreak[] }
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function readPlan(raw: string): ChildPlan {
  const v: unknown = JSON.parse(raw);
  if (!isRecord(v) || typeof v['log'] !== 'string' || typeof v['from'] !== 'number' || !Array.isArray(v['plan'])) {
    throw new Error('every stop: invalid child plan');
  }
  const plan: PlanBreak[] = [];
  for (const item of v['plan']) {
    if (!isRecord(item) || typeof item['at'] !== 'number' || typeof item['how'] !== 'string') {
      throw new Error('every stop: invalid break entry');
    }
    const verb = typeof item['verb'] === 'string' ? item['verb'] : undefined;
    plan.push(verb === undefined ? { at: item['at'], how: item['how'] } : { at: item['at'], how: item['how'], verb });
  }
  return { log: v['log'], from: v['from'], plan };
}
/** Where to say what happened, how many acts there were before this process, and the breaks (every-stop.ts Break). */
const { log, from, plan } = readPlan(process.env['EVERY_STOP'] ?? '');
delete process.env['EVERY_STOP'];
const note = fs.openSync(log, 'w'), write = fs.writeSync, half = fs.writeFileSync, append = fs.appendFileSync;
const read = fs.readFileSync, size = fs.statSync, drop = fs.rmSync;
const here = process.cwd();
let done = from;

const next = (): { how: string; verb?: string } | undefined => plan.find((b) => b.at === done + 1);
const gone = (): never => { write(note, 'gone\n'); process.kill(process.pid, 'SIGKILL'); throw new Error('unreachable'); };
/** After an act: says so, and breaks if it is this one. */
function did(name: string, ways: string): boolean {
  const how = next()?.how;
  done++;
  write(note, `${ways}\t${name}\n`);
  if (how === 'stop') gone();
  return how === 'lost';
}
/** Before an act: true when it is not to happen. It counts as one all the same. What would fail by itself is no act, so it waits for
 *  the one it was meant for. */
function refused(name: string, ways: string): boolean {
  const due = next();
  if (due?.how !== 'fail' || due.verb !== name.split(' ')[0]) return false;
  done++;
  write(note, `${ways}\t${name}\n`);
  return true;
}
const temp = `${tmpdir()}/`;
/** Named from the folder it runs in, or from the temporary one; anywhere else by its last two parts. */
const place = (path: string): string => (path.startsWith('./') ? path.slice(2) : path.startsWith(`${here}/`) ? path.slice(here.length + 1)
  : path.startsWith(temp) ? `tmp/${path.slice(temp.length)}` : path.split('/').slice(-2).join('/'));
const short = (x: unknown): string => place(String(x)).replaceAll(/[0-9a-f]{8,}|\d{3,}|\.[A-Za-z0-9]{6}$/g, '#').replaceAll(/\s+/g, ' ').slice(0, 60);
const lostError = (name: string): Error => Object.assign(new Error(`every stop: ${name} happened and its answer never came`), { code: 'ETIMEDOUT' });
const failError = (name: string): Error => Object.assign(new Error(`every stop: ${name} did not happen`), { code: 'EIO' });

const FILES = ['writeFile', 'appendFile', 'rename', 'rm', 'unlink', 'rmdir', 'mkdir', 'mkdtemp', 'link', 'symlink', 'copyFile', 'cp',
  'truncate', 'utimes', 'chmod'];
const TO_SECOND = new Set(['rename', 'link', 'symlink', 'copyFile', 'cp']);
type Bytes = string | Uint8Array;
/** What a write or a copy of one file puts there, when it can be cut in two. */
function bytes(what: string, args: unknown[]): Bytes | null {
  let all: unknown = null;
  if (what === 'writeFile' || what === 'appendFile') all = args[1];
  else if ((what === 'copyFile' || what === 'cp') && size(args[0] as string, { throwIfNoEntry: false })?.isFile() === true) all = read(args[0] as string);
  return (typeof all === 'string' || all instanceof Uint8Array) && all.length > 1 ? all : null;
}
/** Of 300 processes killed in the middle of a copy 27 left the new file write-only (measured on macOS): so is this one. */
function writeHalf(what: string, args: unknown[], all: Bytes): void {
  const first = all.slice(0, all.length >> 1), how = args[2] !== null && typeof args[2] === 'object' ? args[2] : {};
  if (what === 'writeFile') half(args[0] as string, first, how);
  else if (what === 'appendFile') append(args[0] as string, first, how);
  else { drop(args[1] as string, { force: true }); half(args[1] as string, first, { mode: 0o200 }); }
}
/** With `recursive`, mkdir does nothing when the folder is there already: that is no act. */
const idle = (what: string, [path, how]: unknown[]): boolean => what === 'mkdir' && how !== null && typeof how === 'object'
  && 'recursive' in how && how.recursive === true && size(path as string, { throwIfNoEntry: false }) !== undefined;
let inside = 0;
function files(on: typeof fs | typeof fs.promises, suffix: string): void {
  for (const what of FILES) {
    const real: unknown = Reflect.get(on, `${what}${suffix}`);
    if (typeof real !== 'function') continue;
    Reflect.set(on, `${what}${suffix}`, (...args: unknown[]): unknown => {
      if (inside > 0 || idle(what, args)) return Reflect.apply(real, on, args); // Node's own rmSync removes a folder through these
      const name = `fs.${what} ${short(args[TO_SECOND.has(what) ? 1 : 0])}`, all = bytes(what, args);
      const ways = all === null ? 'stop,fail' : 'stop,fail,half';
      if (all !== null && next()?.how === 'half') {
        inside++;
        writeHalf(what, args, all);
        write(note, `${ways}\t${name}\n`);
        gone();
      }
      if (refused(name, ways)) {
        if (suffix === '') return Promise.reject(failError(name));
        throw failError(name);
      }
      let answer: unknown;
      inside++;
      try { answer = Reflect.apply(real, on, args); } finally { inside--; }
      if (answer instanceof Promise) return answer.then((v: unknown) => { did(name, ways); return v; });
      did(name, ways);
      return answer;
    });
  }
}
files(fs, 'Sync');
files(fs.promises, '');

const command = (args: unknown[]): string => `run ${short(args[0])}${Array.isArray(args[1]) ? ` ${args[1].slice(0, 2).map(short).join(' ')}` : ''}`;
/** In place of a program that is not to run: starting it fails the way a missing one does. */
const NOWHERE = '/nonexistent/every-stop', ALL = 'stop,lost,fail';
for (const what of ['spawnSync', 'execFileSync', 'execSync'] as const) {
  const real: unknown = cp[what];
  if (typeof real !== 'function') continue;
  Reflect.set(cp, what, (...args: unknown[]): unknown => {
    const name = command(args);
    if (refused(name, ALL)) return Reflect.apply(real, cp, [NOWHERE, ...args.slice(1)]);
    const answer: unknown = Reflect.apply(real, cp, args);
    if (!did(name, ALL)) return answer;
    if (what !== 'spawnSync') throw lostError(name);
    return { ...Object(answer), status: null, signal: 'SIGTERM', error: lostError(name) };
  });
}
/** A program run beside this one has happened when it ends; the answer says whether its own is to be lost. */
function ends(run: unknown, name: string, ways: string): () => boolean {
  let lost = false;
  if (run instanceof cp.ChildProcess) run.prependOnceListener('exit', () => { lost = did(name, ways); });
  return () => lost;
}
// `exec` runs through `execFile`, which counts it.
for (const what of ['spawn', 'execFile', 'fork'] as const) {
  const real: unknown = cp[what];
  if (typeof real !== 'function') continue;
  const mine = (...args: unknown[]): unknown => {
    const name = command(args), told = args.at(-1);
    // Who hands in no callback hears of the end by an event: there its answer cannot be lost.
    const ways = typeof told === 'function' ? ALL : 'stop,fail';
    if (refused(name, ways)) return Reflect.apply(real, cp, [NOWHERE, ...args.slice(1)]);
    let lost = (): boolean => false;
    if (typeof told === 'function') args[args.length - 1] = (...got: unknown[]): unknown => told(...(lost() ? [lostError(name), '', ''] : got));
    const run: unknown = Reflect.apply(real, cp, args);
    lost = ends(run, name, ways);
    return run;
  };
  const promised: unknown = Reflect.get(real, promisify.custom);
  if (typeof promised === 'function') {
    Reflect.set(mine, promisify.custom, (...args: unknown[]): unknown => {
      const name = command(args);
      if (refused(name, ALL)) return Reflect.apply(promised, cp, [NOWHERE, ...args.slice(1)]);
      const run: Promise<unknown> = Reflect.apply(promised, cp, args), child: unknown = Reflect.get(run, 'child'), lost = ends(child, name, ALL);
      return Object.assign(run.then((answer) => { if (lost()) throw lostError(name); return answer; }), { child });
    });
  }
  Reflect.set(cp, what, mine);
}
const real = { fetch: globalThis.fetch };
globalThis.fetch = async (...args) => {
  const name = `fetch ${short(args[0] instanceof Request ? args[0].url : args[0])}`;
  if (refused(name, ALL)) throw failError(name);
  const answer = await real.fetch(...args);
  if (did(name, ALL)) throw lostError(name);
  return answer;
};
syncBuiltinESMExports();
