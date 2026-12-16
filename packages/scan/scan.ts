// scan(): walk once, read once, lex once, extract every fact once. Work is spread over worker threads in small
// batches pulled from one queue, so a few large files never leave the other workers idle.
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { createExtractor } from './extract.ts';
import { kindOf } from './facts.ts';
import type { FileFacts, FileKind, ScanSpec } from './facts.ts';
import { createResolver } from './resolve.ts';
import type { Resolver } from './resolve.ts';
import { walk } from './walk.ts';
import { runBatch } from './worker.ts';
import type { Batch, BatchResult, WorkerInit } from './worker.ts';
export interface ScanOptions {
  readonly spec: ScanSpec;
  readonly exclude?: readonly string[];
  /** Worker threads; 0 scans on this thread. Default: available parallelism, or 0 under 400 files. */
  readonly workers?: number;
  readonly batchSize?: number;
}
export interface ScanTimings {
  readonly walkMs: number;
  readonly extractMs: number;
  readonly resolveSetupMs: number;
  readonly totalMs: number;
  readonly workers: number;
}
export interface ScanResult {
  readonly root: string;
  /** Every walked path, any extension. */
  readonly listed: readonly string[];
  /** Facts for every readable file of a known kind, sorted by path. */
  readonly files: readonly FileFacts[];
  readonly byPath: ReadonlyMap<string, FileFacts>;
  readonly resolve: Resolver;
  readonly packages: ReadonlyMap<string, string>;
  /** Files that are a workspace package's entry (main / exports): a door by definition. */
  readonly entries: ReadonlySet<string>;
  readonly errors: readonly string[];
  readonly timings: ScanTimings;
}
const DEFAULT_BATCH = 40;
function inThread(root: string, spec: ScanSpec, items: (readonly [string, FileKind])[]): BatchResult {
  return runBatch(root, createExtractor(spec), spec, { id: 0, items });
}
function inWorkers(root: string, spec: ScanSpec, items: (readonly [string, FileKind])[], count: number, batchSize: number): Promise<BatchResult[]> {
  const batches: Batch[] = [];
  for (let k = 0, id = 0; k < items.length; k += batchSize, id++) batches.push({ id, items: items.slice(k, k + batchSize) });
  const results: BatchResult[] = [];
  const init: WorkerInit = { root, spec };
  return new Promise((resolvePromise, reject) => {
    let next = 0;
    let done = 0;
    const workers: Worker[] = [];
    const finish = (): void => {
      for (const w of workers) void w.terminate();
      resolvePromise(results);
    };
    if (batches.length === 0) { resolvePromise(results); return; }
    for (let k = 0; k < count; k++) {
      const w = new Worker(new URL('./worker.ts', import.meta.url), { workerData: init, execArgv: [] });
      workers.push(w);
      const feed = (): void => {
        const b = batches[next++];
        if (b) w.postMessage(b, []);
      };
      w.on('message', (r: BatchResult) => {
        results.push(r);
        done++;
        if (done === batches.length) finish();
        else feed();
      });
      w.on('error', (e) => {
        for (const other of workers) void other.terminate();
        reject(e);
      });
      feed();
      feed();
    }
  });
}
export async function scan(root: string, options: ScanOptions): Promise<ScanResult> {
  const t0 = performance.now();
  const listed = walk(root, { exclude: options.exclude ?? [] });
  const t1 = performance.now();
  const items: (readonly [string, FileKind])[] = [];
  for (const path of listed) {
    const kind = kindOf(path);
    if (kind) items.push([path, kind]);
  }
  // Half the cores: measured on an 8-core M1 (4 fast + 4 slow) under other agents' load, 4 workers ran 2.1-2.2 s and
  // 8 ran 2.5-3.1 s for the same 9k files; the scan is memory-bound, so more threads only contend.
  const auto = items.length < 400 ? 0 : Math.max(1, Math.floor(availableParallelism() / 2));
  const count = Math.min(options.workers ?? auto, Math.ceil(items.length / 10));
  // Start the workers first, then read the package and tsconfig files on this thread while they run.
  const pending = count > 0 ? inWorkers(root, options.spec, items, count, options.batchSize ?? DEFAULT_BATCH) : null;
  const t2a = performance.now();
  const { resolve, packages, entries } = createResolver(root, listed);
  const resolveSetupMs = performance.now() - t2a;
  const results = pending ? await pending : [inThread(root, options.spec, items)];
  const t2 = performance.now();
  const files = results.flatMap((r) => r.facts).toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    root,
    listed,
    files,
    byPath: new Map(files.map((f) => [f.path, f])),
    resolve,
    packages,
    entries,
    errors: results.flatMap((r) => r.errors),
    timings: {
      walkMs: Math.round(t1 - t0),
      extractMs: Math.round(t2 - t1),
      resolveSetupMs: Math.round(resolveSetupMs),
      totalMs: Math.round(performance.now() - t0),
      workers: count,
    },
  };
}
