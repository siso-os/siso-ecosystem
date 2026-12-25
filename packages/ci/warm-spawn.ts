// SPDX-License-Identifier: MIT
// `node <file.ts> <args>` without starting Node: warm processes wait in a pool, and one of them runs the program as if it were new (what that means
// is in warm-spawn-worker.ts). The answer is that of `spawnSync`: exit code, standard output, standard error.
//
// Any process may use a pool whose folder it knows; the one that made it starts the warm ones and ends them. A folder holds for each of them:
//   <n>.idle | <n>.busy   free or taken. Taking it is a rename, so only one caller can.
//   <n>/jobs, <n>/said    pipes: a bell for a new job, and the answer
//   <n>/pid, job.json, in, out, err
//   kept/                 stripped text and compiled code of the files that ran, each beside its full text
//
// What it gains (GitHub Actions, run 51781430323, 50 command lines of this repo, 30 rounds): 5.4 times where the real process takes under 50 ms, which
// is mostly the start of Node; 1.8 times where it takes over 100 ms, which is mostly the program's own work; 2.5 times in wall time and 2.2 in CPU time
// over all. The program's own work gains nothing, on purpose: to keep it quick from call to call is to keep its state. See warm-spawn-bench.ts.
//
// Never a wait for a free one, never a guess: nobody free, another start-up environment or a program that needs a process of its own means a real one.
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../contract/contract.api.ts';

export interface WarmJob {
  readonly file: string; readonly args: readonly string[]; readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly ppid: number;
}
export interface WarmOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly input?: string | Buffer;
  /** In milliseconds, as for `spawnSync`. */
  readonly timeout?: number;
}
export interface WarmResult {
  /** Null when it was stopped at the timeout or by a signal. */
  readonly status: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  /** `warm`, or why a real process was started. */
  readonly how: 'warm' | 'nobody free' | 'other environment' | `needs its own: ${string}`;
  /** The warm process that ended with this job, and why. */
  readonly ended: { readonly name: string; readonly why: string } | null;
}

const isText = (x: unknown): x is string => typeof x === 'string';
export function isWarmJob(x: unknown): x is WarmJob {
  return isRecord(x) && isText(x['file']) && Array.isArray(x['args']) && x['args'].every(isText) && isText(x['cwd'])
    && isRecord(x['env']) && Object.values(x['env']).every(isText) && typeof x['ppid'] === 'number';
}

/** What Node or the C library reads only once, at the start: a warm process has it for good. Null: this asks for a process of its own. */
function startUp(env: Readonly<Record<string, string>>): string | null {
  const read = Object.entries(env).filter(([name]) => /^(?:NODE_|LANG|LC_|LD_|DYLD_|UV_|OPENSSL_|SSL_|ICU_|MALLOC_|GLIBC_)/.test(name)
    && !['NODE_ENV', 'NODE_TEST_CONTEXT', 'NODE_COMPILE_CACHE', 'NODE_COMPILE_CACHE_PORTABLE'].includes(name));
  return read.some(([name]) => name === 'NODE_OPTIONS' || name === 'NODE_V8_COVERAGE') ? null : read.map((entry) => entry.join('=')).toSorted().join('\n');
}
const setOnly = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));

/** The program did what only a process of its own can do, and too late to start again: there is no answer. */
export class Refused extends Error {
  override name = 'Refused';
  readonly ended: string;
  constructor(ended: string, message: string) {
    super(message);
    this.ended = ended;
  }
}

/** Take a free warm process, for this caller alone. */
function take(pool: string): string | null {
  for (const name of readdirSync(pool)) {
    if (!name.endsWith('.idle')) continue;
    try {
      renameSync(join(pool, name), join(pool, name.replace('.idle', '.busy')));
      return name.slice(0, -'.idle'.length);
    } catch (error) { // someone else was faster
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return null;
}
const PAUSE = new Int32Array(new SharedArrayBuffer(4));
/** All that is said until a line is full, or, for the last job of a process, until it is gone. Null when the time is over. */
function listen(said: number, timeout: number): string | null {
  const until = performance.now() + timeout, buffer = Buffer.alloc(4096);
  let text = '', pause = 0.05;
  while (performance.now() < until) {
    let read = -1;
    try {
      read = readSync(said, buffer);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EAGAIN')) throw error;
    }
    if (read === 0) return text;
    if (read > 0) text += buffer.toString('latin1', 0, read);
    if (text.endsWith('\n') && !text.startsWith('last')) return text;
    Atomics.wait(PAUSE, 0, 0, pause);
    pause = Math.min(1, pause * 1.3);
  }
  return null;
}

function cold({ file, args, cwd, env }: WarmJob, how: WarmResult['how'], { input, timeout }: WarmOptions): WarmResult {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [file, ...args], {
    cwd, env, maxBuffer: Infinity, ...(input === undefined ? {} : { input }), ...(timeout === undefined ? {} : { timeout }),
  });
  if (error !== undefined && !('code' in error && error.code === 'ETIMEDOUT')) throw error;
  return { status, stdout, stderr, how, ended: null };
}
/** Run `node <file> <args>` on the pool in this folder. */
export function runWarm(pool: string, file: string, args: readonly string[], options: WarmOptions = {}): WarmResult {
  const cwd = resolve(options.cwd ?? '.'), env = setOnly(options.env ?? process.env);
  const job: WarmJob = { file: resolve(cwd, file), args, cwd, env, ppid: process.pid };
  if (startUp(env) !== readFileSync(join(pool, 'start-up'), 'utf8')) return cold(job, 'other environment', options);
  const name = take(pool);
  if (name === null) return cold(job, 'nobody free', options);
  const at = join(pool, name), busy = `${at}.busy`;
  writeFileSync(join(at, 'job.json'), JSON.stringify(job));
  writeFileSync(join(at, 'in'), options.input ?? '');
  const said = openSync(join(at, 'said'), constants.O_RDONLY | constants.O_NONBLOCK);
  let answer: string | null = null;
  try {
    if (!ring(join(at, 'jobs'))) {
      rmSync(busy, { force: true });
      return { ...cold(job, 'nobody free', options), ended: { name, why: 'it was gone' } };
    }
    answer = listen(said, options.timeout ?? Infinity);
    if (answer === null) process.kill(Number(readFileSync(join(at, 'pid'), 'utf8')), 'SIGKILL');
  } finally {
    closeSync(said);
  }
  const [word, code, ...why] = (answer ?? '').trim().split(' '), stays = word === 'done' || word === 'cold';
  const result: WarmResult = {
    status: code === undefined || word === 'cold' ? null : Number(code), stdout: readFileSync(join(at, 'out')), stderr: readFileSync(join(at, 'err')),
    how: 'warm', ended: stays ? null : { name, why: answer === null ? 'timeout' : why.join(' ') || 'it was killed' },
  };
  if (stays) renameSync(busy, `${at}.idle`);
  else rmSync(busy, { force: true });
  if (word === 'refused') throw new Refused(name, `warm-spawn: ${file} asked for ${why.join(' ')} after it had begun. Start it with spawnSync`);
  return word === 'cold' ? cold(job, `needs its own: ${why.join(' ')}`, options) : result;
}
/** Wake it. False when it is gone: then nothing of the job has run. */
function ring(jobs: string): boolean {
  let bell: number;
  try {
    bell = openSync(jobs, constants.O_WRONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENXIO') return false;
    throw error;
  }
  writeSync(bell, '!');
  closeSync(bell);
  return true;
}

const FLAGS = ['--experimental-vm-modules', '--experimental-import-meta-resolve'], WORKER = fileURLToPath(new URL('./warm-spawn-worker.ts', import.meta.url));
export class WarmPool {
  readonly folder: string = mkdtempSync(join(tmpdir(), 'siso-warm-'));
  /** How many warm processes were started. More than the size: that many ended with a job. */
  started = 0;
  readonly #env: Readonly<Record<string, string>>;
  readonly #alive = new Map<string, { readonly child: ChildProcess; readonly bell: number }>();

  constructor(size = 1, env: Readonly<Record<string, string | undefined>> = process.env) {
    this.#env = setOnly(env);
    const read = startUp(this.#env);
    if (read === null) throw new Error('warm-spawn: with NODE_OPTIONS or NODE_V8_COVERAGE every program needs a process of its own');
    writeFileSync(join(this.folder, 'start-up'), read);
    mkdirSync(join(this.folder, 'kept'));
    for (let i = 0; i < size; i++) this.#start();
  }
  #start(): void {
    const name = String(++this.started), at = join(this.folder, name);
    mkdirSync(at);
    execFileSync('mkfifo', [join(at, 'jobs'), join(at, 'said')]);
    for (const file of ['in', 'out', 'err']) writeFileSync(join(at, file), '');
    const bell = openSync(join(at, 'jobs'), constants.O_RDWR); // while this is open they wait for work, and they leave when this process is gone
    const args = [...FLAGS, WORKER, at];
    const err = openSync(join(at, 'err'), 'w'); // a file, as for every job: from a pipe Node would make something that stays
    const child = spawn(process.execPath, args, { env: this.#env, stdio: ['ignore', 'ignore', err] });
    closeSync(err);
    child.unref();
    child.once('exit', () => { this.#ended(name); });
    this.#alive.set(name, { child, bell });
  }
  #ended(name: string): void {
    const one = this.#alive.get(name);
    if (one === undefined) return;
    this.#alive.delete(name);
    closeSync(one.bell);
    rmSync(join(this.folder, `${name}.idle`), { force: true });
    if (this.#booted(name)) this.#start(); // one that never got ready would not the next time either
    else process.stderr.write(`warm-spawn: a warm process did not start\n${readFileSync(join(this.folder, name, 'err'), 'utf8')}`);
  }
  #booted(name: string): boolean {
    return existsSync(join(this.folder, name, 'pid'));
  }
  /** The process numbers of those that are there now. */
  get pids(): number[] {
    return [...this.#alive.values()].flatMap(({ child }) => child.pid ?? []);
  }
  /** Wait until someone is free, at most this long. No call needs it: with nobody free a real process is started. */
  ready(timeout: number): boolean {
    const until = performance.now() + timeout, free = (): boolean => readdirSync(this.folder).some((name) => name.endsWith('.idle'));
    while (!free() && performance.now() < until) Atomics.wait(PAUSE, 0, 0, 2);
    return free();
  }
  run(file: string, args: readonly string[] = [], options: WarmOptions = {}): WarmResult {
    try {
      const result = runWarm(this.folder, file, args, options);
      if (result.ended !== null) this.#ended(result.ended.name);
      return result;
    } catch (error) {
      if (error instanceof Refused) this.#ended(error.ended);
      throw error;
    }
  }
  /** Send them all home. Resolves when they are gone. */
  async close(): Promise<void> {
    const all = [...this.#alive], gone: Promise<unknown>[] = [];
    this.#alive.clear();
    for (const [name, { child, bell }] of all) {
      child.ref();
      if (child.exitCode === null && child.signalCode === null) gone.push(once(child, 'exit'));
      if (!this.#booted(name)) child.kill('SIGKILL');
      closeSync(bell);
    }
    for (const one of gone) await one;
    rmSync(this.folder, { recursive: true, force: true });
  }
}
