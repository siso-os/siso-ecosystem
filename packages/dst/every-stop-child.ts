// Loaded in front of a program by everyStop's `life.node`: counts what it does outside itself and breaks it where the plan says.
// Reads are not acts: a stop after a read leaves what the stop before it left. It does not see a write through an open file, a
// stream or a callback of node:fs, nor what the programs it runs do inside: for those hand in a port with `life.on`.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

/** Where to say what happened, how many acts there were before this process, and the breaks: `log<tab>from<tab>3:stop,5:lost`. */
const [log = '', from = '', breaks = ''] = (process.env['EVERY_STOP'] ?? '').split('\t');
const plan = new Map(breaks.split(',').map((b) => { const [at = '', how = ''] = b.split(':'); return [Number(at), how]; }));
delete process.env['EVERY_STOP'];
const note = fs.openSync(log, 'w'), write = fs.writeSync, half = fs.writeFileSync, append = fs.appendFileSync;
const read = fs.readFileSync, size = fs.statSync, drop = fs.rmSync;
const here = process.cwd();
let done = Number(from);

const next = (): string | undefined => plan.get(done + 1);
const gone = (): never => { write(note, 'gone\n'); process.kill(process.pid, 'SIGKILL'); throw new Error('unreachable'); };
/** After an act: says so, and breaks if it is this one. */
function did(name: string, ways: string): boolean {
  const how = next();
  done++;
  write(note, `${ways}\t${name}\n`);
  if (how === 'stop') gone();
  return how === 'lost';
}
const temp = `${tmpdir()}/`;
/** Named from the folder it runs in, or from the temporary one; anywhere else by its last two parts. */
const place = (path: string): string => (path.startsWith('./') ? path.slice(2) : path.startsWith(`${here}/`) ? path.slice(here.length + 1)
  : path.startsWith(temp) ? `tmp/${path.slice(temp.length)}` : path.split('/').slice(-2).join('/'));
const short = (x: unknown): string => place(String(x)).replaceAll(/[0-9a-f]{8,}|\d{3,}|\.[A-Za-z0-9]{6}$/g, '#').replaceAll(/\s+/g, ' ').slice(0, 60);
const lostError = (name: string): Error => Object.assign(new Error(`every stop: ${name} happened and its answer never came`), { code: 'ETIMEDOUT' });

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
/** With `recursive`, mkdir answers undefined when every folder was there already: it did nothing, so it is no act. */
const deep = (how: unknown): boolean => how !== null && typeof how === 'object' && 'recursive' in how && how.recursive === true;
let inside = 0;
function files(on: typeof fs | typeof fs.promises, suffix: string): void {
  for (const what of FILES) {
    const real: unknown = Reflect.get(on, `${what}${suffix}`);
    if (typeof real !== 'function') continue;
    Reflect.set(on, `${what}${suffix}`, (...args: unknown[]): unknown => {
      if (inside > 0) return Reflect.apply(real, on, args); // Node's own rmSync removes a folder through these
      const name = `fs.${what} ${short(args[TO_SECOND.has(what) ? 1 : 0])}`, all = bytes(what, args);
      const ways = all === null ? 'stop' : 'stop,half';
      if (all !== null && next() === 'half') {
        inside++;
        writeHalf(what, args, all);
        write(note, `${ways}\t${name}\n`);
        gone();
      }
      const acted = (value: unknown): boolean => what !== 'mkdir' || value !== undefined || !deep(args[1]);
      let answer: unknown;
      inside++;
      try { answer = Reflect.apply(real, on, args); } finally { inside--; }
      if (answer instanceof Promise) return answer.then((v: unknown) => { if (acted(v)) did(name, ways); return v; });
      if (acted(answer)) did(name, ways);
      return answer;
    });
  }
}
files(fs, 'Sync');
files(fs.promises, '');

const command = (args: unknown[]): string => `run ${short(args[0])}${Array.isArray(args[1]) ? ` ${args[1].slice(0, 2).map(short).join(' ')}` : ''}`;
for (const what of ['spawnSync', 'execFileSync', 'execSync'] as const) {
  const real: unknown = cp[what];
  if (typeof real !== 'function') continue;
  Reflect.set(cp, what, (...args: unknown[]): unknown => {
    const name = command(args), answer: unknown = Reflect.apply(real, cp, args);
    if (!did(name, 'stop,lost')) return answer;
    if (what !== 'spawnSync') throw lostError(name);
    return { ...Object(answer), status: null, signal: 'SIGTERM', error: lostError(name) };
  });
}
/** A program run beside this one has happened when it ends. */
const ends = (run: unknown, args: unknown[]): void => {
  if (run instanceof cp.ChildProcess) run.prependOnceListener('exit', () => { did(command(args), 'stop'); });
};
for (const what of ['spawn', 'execFile', 'exec', 'fork'] as const) {
  const real: unknown = cp[what];
  if (typeof real !== 'function') continue;
  const mine = (...args: unknown[]): unknown => { const run: unknown = Reflect.apply(real, cp, args); ends(run, args); return run; };
  const promised: unknown = Reflect.get(real, promisify.custom);
  if (typeof promised === 'function') {
    Reflect.set(mine, promisify.custom, (...args: unknown[]): unknown => {
      const run: unknown = Reflect.apply(promised, cp, args);
      ends(Reflect.get(Object(run), 'child'), args);
      return run;
    });
  }
  Reflect.set(cp, what, mine);
}
const real = { fetch: globalThis.fetch };
globalThis.fetch = async (...args) => {
  const answer = await real.fetch(...args), name = `fetch ${short(args[0] instanceof Request ? args[0].url : args[0])}`;
  if (did(name, 'stop,lost')) throw lostError(name);
  return answer;
};
syncBuiltinESMExports();
