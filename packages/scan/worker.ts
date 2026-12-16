// A scan worker: reads and extracts the batches of paths the main thread posts, and posts the facts back.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { createExtractor } from './extract.ts';
import type { FileFacts, FileKind, ScanSpec } from './facts.ts';

export interface WorkerInit {
  readonly root: string;
  readonly spec: ScanSpec;
}
export interface Batch {
  readonly id: number;
  readonly items: readonly (readonly [string, FileKind])[];
}
export interface BatchResult {
  readonly id: number;
  readonly facts: readonly FileFacts[];
  readonly errors: readonly string[];
}

/** Reads and extracts one batch. Shared by the worker and the in-thread path. */
export function runBatch(root: string, extract: ReturnType<typeof createExtractor>, spec: ScanSpec, batch: Batch): BatchResult {
  const facts: FileFacts[] = [];
  const errors: string[] = [];
  for (const [path, kind] of batch.items) {
    try {
      const buf = readFileSync(join(root, path));
      if (kind !== 'source' && buf.length > spec.maxTextBytes) continue;
      facts.push(extract(path, kind, buf.toString('utf8')));
    } catch (e) {
      errors.push(`${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { id: batch.id, facts, errors };
}

if (parentPort && workerData) {
  const init = workerData as WorkerInit;
  const extract = createExtractor(init.spec);
  const port = parentPort;
  port.on('message', (batch: Batch) => port.postMessage(runBatch(init.root, extract, init.spec, batch)));
}
