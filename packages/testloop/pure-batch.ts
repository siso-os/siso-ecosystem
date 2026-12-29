// Runs test files proven pure together, in as few processes as the machine has room for, and every other file alone.
// pure-scan.ts proves; pure-sentinel.ts watches each shared process, so what the scan missed fails and names its file.
import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { invoke, REPORTER } from './exec.ts';
import type { FileResult } from './exec.ts';
import { makeGraph } from './graph.ts';
import { runShared } from './module-isolator.ts';
import type { SharedOptions } from './module-isolator.ts';
import { lpt, pool } from './plan.ts';
import { scanPurity } from './pure-scan.ts';
import type { Purity } from './pure-scan.ts';

export interface PureBatchOptions extends SharedOptions {
  /** Processes at once. */ readonly concurrency?: number;
  /** Pure files per process, 50 unless given. */ readonly perProcess?: number;
}
export interface PureBatchResult { readonly ok: boolean; readonly purity: readonly Purity[]; readonly results: readonly FileResult[] }
// The query ends in .ts because an installed kit strips types by that ending.
const SENTINEL = `${pathToFileURL(join(import.meta.dirname, 'pure-sentinel.ts')).href}?timers.ts`;
const LOAD_LEAK = /pure-sentinel: module load leaked/;

/** A shared run under the sentinel. It cannot name a file that leaked while loading, so then each file is asked alone. */
export async function runBatch(o: SharedOptions): Promise<FileResult[]> {
  const shared = await runShared(o, [SENTINEL]);
  if (!shared.some((r) => r.errors.some((e) => LOAD_LEAK.test(e)))) return shared;
  const out: FileResult[] = [];
  for (const file of o.files) {
    const [r] = await runShared({ ...o, files: [file] }, [SENTINEL]);
    if (r) out.push(r.errors.some((e) => LOAD_LEAK.test(e)) ? { ...r, ok: false, errors: [`${file} leaked while loading`, ...r.errors] } : r);
  }
  // The batch was red. If no file is red alone, the batch's own verdict stands.
  return out.some((r) => !r.ok) ? out : shared;
}
async function runAlone(o: SharedOptions, file: string): Promise<FileResult[]> {
  const scratch = mkdtempSync(join(tmpdir(), 'siso-alone-'));
  try {
    const run = await invoke({ files: [file], isolation: 'process' }, {
      root: o.root, scratch, reporter: REPORTER, timeoutMs: o.timeoutMs ?? 30_000, tracer: null,
    });
    return [...run.results];
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
/** Scans repo-relative test files, then runs them all. Results keep the order the files were given in. */
export async function runPureBatch(o: PureBatchOptions): Promise<PureBatchResult> {
  const root = resolve(o.root), limit = Math.max(1, o.concurrency ?? availableParallelism());
  const purity = scanPurity(makeGraph(root), o.files);
  const pure = purity.filter((p) => p.pure).map((p) => p.file);
  const shards = lpt(pure, () => 1, Math.min(limit, Math.ceil(pure.length / Math.max(1, o.perProcess ?? 50))));
  const jobs = [...shards.map((files) => () => runBatch({ ...o, root, files })),
    ...purity.filter((p) => !p.pure).map((p) => () => runAlone({ ...o, root }, p.file))];
  const ran = new Map((await pool(jobs, limit, (job) => job())).flat().map((r) => [r.file, r]));
  const results = o.files.flatMap((f) => ran.get(f) ?? []);
  return { ok: o.files.length > 0 && results.length === o.files.length && results.every((r) => r.ok), purity, results };
}
