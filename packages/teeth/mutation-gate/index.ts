import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sha256 } from '../../contract/contract.api.ts';
import { emptyTestFiles, parseTap, verdict } from '../strict-test-assert.ts';
import { runWorkerSchemata, type Mutant } from '../worker-schemata.ts';

export type { Mutant };

/** One self-contained Node test project. Supply all inputs as portable relative paths and UTF-8 text.
 * Use only deterministic tests with no dependencies outside this snapshot. Copies isolate edits, not untrusted code. */
export interface MutationPlan {
  readonly files: Readonly<Record<string, string>>;
  readonly target: string;
  readonly tests: readonly string[];
  readonly mutants: readonly Mutant[];
  readonly timeoutMs?: number;
  /** `worker-schemata` judges mutants in warm worker threads, and gives each one a worker cannot judge exactly a process of its own.
   * The baseline runs in a process either way. Without it, every mutant does. */
  readonly mode?: 'subprocess' | 'worker-schemata';
  /** Use a trusted directory. Grant publication only to the trusted writer. */
  readonly cache?: { readonly directory: string; readonly publish?: boolean };
}

type Outcome = 'passed' | 'assertion' | 'timeout' | 'error';
export interface MutationLedger {
  readonly key: string;
  readonly cached: boolean;
  readonly ok: boolean;
  readonly baseline: Outcome;
  readonly results: readonly { readonly id: string; readonly status: 'killed' | 'survived' | 'timeout' | 'error' }[];
}

function validate(plan: MutationPlan, timeout: number): string {
  const { target, files, tests, mutants } = plan;
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new Error('Invalid timeout');
  for (const file of Object.keys(files)) {
    if (!file.split('/').every(part => /^[\w@][\w@.-]*$/.test(part))) throw new Error('Unsafe project path');
  }
  const original = files[target];
  if (!Object.hasOwn(files, target) || original === undefined) throw new Error('Missing mutation target');
  if (!tests.length || new Set(tests).size !== tests.length ||
      tests.some(file => !Object.hasOwn(files, file) || file === target)) throw new Error('Invalid test manifest');
  if (!mutants.length || new Set(mutants.map(m => m.id)).size !== mutants.length) throw new Error('Expected unique mutants');
  for (const { id, offset, from, to } of mutants) {
    if (!id.trim() || !Number.isSafeInteger(offset) || offset < 0 || !from || from === to || !original.startsWith(from, offset)) {
      throw new Error('Invalid or stale mutation');
    }
  }
  return original;
}

// A fresh copy per run keeps test side effects out of subsequent observations. With isolation disabled there
// is one Node process, so the timeout also stops a mutant stuck in a synchronous loop in the test body.
function observe(plan: MutationPlan, target: string, timeout: number): Outcome {
  const cwd = mkdtempSync(join(tmpdir(), 'mutation-'));
  try {
    for (const [path, source] of Object.entries(plan.files)) {
      const file = join(cwd, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, path === plan.target ? target : source, { flag: 'wx' });
    }
    const args = ['--test', '--experimental-test-isolation=none', '--test-reporter=tap', ...plan.tests];
    const run = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout, killSignal: 'SIGKILL', env: { TZ: 'UTC' } });
    if (run.error && 'code' in run.error && run.error.code === 'ETIMEDOUT') return 'timeout';
    if (run.error || run.signal || run.status === null) return 'error';
    const summary = parseTap(run.stdout);
    if (!summary || summary.pass + summary.fail !== summary.tests || emptyTestFiles(run.stdout).length > 0) return 'error';
    if (summary.skipped || summary.todo || summary.cancelled) return 'error';
    if (verdict(summary, run.status).ok) return 'passed';
    const assertions = [...run.stdout.matchAll(/^\s*code: 'ERR_ASSERTION'$/gm)].length;
    return run.status === 1 && assertions > 0 && assertions === summary.fail ? 'assertion' : 'error';
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Exact comparison binds every row to this plan. Truncated, stale or red entries never authorize a hit.
function matches(file: string, expected: string): boolean {
  try {
    return readFileSync(file, 'utf8') === expected;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function publish(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const stage = mkdtempSync(join(dirname(file), '.publish-'));
  try {
    const temp = join(stage, 'verdict');
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o444, flush: true });
    try {
      linkSync(temp, file);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** A cache hit requires the same runner, runtime, snapshot, tests and ordered edit manifest.
 * Only a green baseline followed by a complete set of assertion kills can publish a ledger. */
export function runMutationGate(plan: MutationPlan): MutationLedger {
  const timeout = plan.timeoutMs ?? 30_000;
  const original = validate(plan, timeout);
  const { files, target, tests, mutants, cache } = plan;
  const inputs = Object.keys(files).toSorted().map(path => [path, files[path]]);
  const edits = mutants.map(({ id, offset, from, to }) => [id, offset, from, to]);
  const fast = plan.mode === 'worker-schemata';
  const engine = ['mutation-gate/index.ts', 'strict-test-assert.ts', ...(fast ? ['worker-schemata.ts'] : [])];
  const runner = engine.map(path => sha256(readFileSync(join(import.meta.dirname, '..', path))));
  const mode = fast ? ['worker-schemata'] : [];
  const key = sha256(JSON.stringify([runner, process.version, process.platform, process.arch, inputs, target, tests, timeout, edits, ...mode]));
  const file = cache && join(cache.directory, key + '.json');
  const green = mutants.map(({ id }) => ({ id, status: 'killed' as const }));
  const expected = JSON.stringify({ key, baseline: 'passed', results: green }) + '\n';
  if (file && matches(file, expected)) return { key, cached: true, ok: true, baseline: 'passed', results: green };

  const baseline = observe(plan, original, timeout);
  if (baseline !== 'passed') return { key, cached: false, ok: false, baseline, results: [] };
  const read = (path: string): string | undefined => Object.hasOwn(files, path) ? files[path] : undefined;
  const warm = fast ? runWorkerSchemata({ read, target, tests, mutants, timeoutMs: timeout }).verdicts : null;
  const results = mutants.map(({ id, offset, from, to }) => {
    const source = original.slice(0, offset) + to + original.slice(offset + from.length);
    const outcome = warm?.get(id) ?? observe(plan, source, timeout);
    const status = outcome === 'assertion' ? 'killed' : outcome === 'passed' ? 'survived' : outcome;
    return { id, status } as const;
  });
  const ok = results.every(row => row.status === 'killed');
  if (ok && file && cache?.publish) publish(file, expected);
  return { key, cached: false, ok, baseline, results };
}
