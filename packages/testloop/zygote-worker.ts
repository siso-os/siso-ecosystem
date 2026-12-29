// Warm workers: Node processes that have booted and loaded node:test before there is a file to run. Each runs one file and
// ends, so no state or stale module reaches the next, and a replacement boots while the file runs.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { attribute, childEnv, LOADER_ARGS } from './exec.ts';
import type { Exit, FileResult } from './exec.ts';
import { parseEvents } from './parse.ts';
import { pool } from './plan.ts';

export interface WarmPoolOptions {
  readonly root: string;
  /** Workers kept ready, and files run at once. */ readonly size?: number;
  readonly timeoutMs?: number;
}
export interface WarmPool {
  /** Resolves when every waiting worker has booted. */ readonly ready: () => Promise<void>;
  readonly run: (file: string) => Promise<FileResult>;
  readonly runAll: (files: readonly string[]) => Promise<FileResult[]>;
  /** Ends every worker, waiting or running. */ readonly close: () => void;
}
interface Worker { readonly child: ChildProcess; readonly booted: Promise<boolean>; readonly tail: () => string }
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** The worker's whole program, sent as text. It loads no repo module by its plain address, so a test never meets a stale one.
 *  node:test ends its run when nothing is left to wait for, which would also end the process: `linger` keeps it up until the
 *  events are read and sent. The worker then waits to be killed, because a message can lose a race with its sender's exit. */
const program = (reporter: string): string => `
const { run } = require('node:test');
require('node:assert/strict');
import(${JSON.stringify(`${reporter}?warm.ts`)}).then(({ eventLine }) => {
  process.once('message', ({ id, file, timeoutMs }) => {
    const send = process.send.bind(process), linger = () => { setTimeout(() => {}, 10_000); };
    let events = '';
    process.once('beforeExit', linger);
    run({ files: [file], isolation: 'none', timeout: timeoutMs })
      .on('data', (event) => { events += eventLine(event); })
      .on('end', () => { process.once('disconnect', () => process.exit()); linger(); send({ id, events }); });
  });
  process.send('ready');
});`;

function boot(root: string): Worker {
  const args = [...LOADER_ARGS, '-e', program(pathToFileURL(join(import.meta.dirname, 'reporter.ts')).href)];
  const child = spawn(process.execPath, args, { cwd: root, env: childEnv(process.env), detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let tail = '';
  const add = (b: Buffer): void => { tail = (tail + b.toString('utf8')).slice(-2000); };
  child.stdout?.on('data', add);
  child.stderr?.on('data', add);
  const booted = new Promise<boolean>((done) => {
    child.once('message', (m) => { done(m === 'ready'); });
    child.once('error', () => { done(false); });
    child.once('exit', () => { done(false); });
  });
  return { child, booted, tail: () => tail.trim() };
}
/** The worker and whatever its test started. */
function kill({ child }: Worker): void {
  try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}
/** Sends one file and waits for its events, the worker's end or the deadline, whichever is first. */
function execute({ child }: Worker, file: string, timeoutMs: number, capMs: number): Promise<{ readonly events: string; readonly exit: Exit }> {
  return new Promise((done) => {
    const id = randomUUID();
    const finish = (events: string, exit: Exit): void => { clearTimeout(timer); done({ events, exit }); };
    const timer = setTimeout(() => { finish('', { code: null, signal: 'SIGKILL', timedOut: true }); }, capMs);
    child.on('message', (m: unknown) => {
      if (isRecord(m) && m['id'] === id && typeof m['events'] === 'string') finish(m['events'], { code: 0, signal: null, timedOut: false });
    });
    child.once('exit', (code, signal) => { finish('', { code, signal, timedOut: false, open: [file] }); });
    child.send({ id, file, timeoutMs }, (e) => { if (e) finish('', { code: null, signal: e.message, timedOut: false }); });
  });
}

/** A pool of warm workers for the test files under `root`. Close it when done: waiting workers keep the process alive. */
export function warmPool(o: WarmPoolOptions): WarmPool {
  const root = resolve(o.root), size = Math.max(1, o.size ?? availableParallelism()), timeoutMs = o.timeoutMs ?? 30_000;
  const idle: Worker[] = [], busy = new Set<Worker>();
  let closed = false;
  const fill = (): void => { if (!closed) while (idle.length < size) idle.push(boot(root)); };
  const run = async (file: string): Promise<FileResult> => {
    if (closed) throw new Error('the warm pool is closed');
    const worker = idle.shift() ?? boot(root);
    busy.add(worker);
    fill();
    const t0 = performance.now();
    const cap = timeoutMs + 5000; // node ends a slow test itself; the cap is for one that blocks the thread
    const { events, exit } = await worker.booted ? await execute(worker, join(root, file), timeoutMs, cap)
      : { events: '', exit: { code: worker.child.exitCode, signal: 'a failed boot', timedOut: false } };
    kill(worker);
    busy.delete(worker);
    const [r] = attribute({ files: [file], isolation: 'none' }, root, parseEvents(events), exit, Math.round(performance.now() - t0));
    if (!r) throw new Error(`no result for ${file}`);
    return r.ok || worker.tail() === '' ? r : { ...r, errors: [...r.errors, worker.tail()] };
  };
  fill();
  return {
    ready: async () => { await pool(idle, size, (w) => w.booted); },
    run,
    runAll: (files) => pool(files, size, run),
    close: () => { closed = true; for (const w of [...idle.splice(0), ...busy]) kill(w); },
  };
}
