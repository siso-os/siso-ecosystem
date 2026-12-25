// siso ci early-red: run checks in EIG/ms order and stop paying for the rest once one has failed.
// Green only when every check ran and passed: a skipped or cancelled one is never a pass.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts';
import { orderByEig, type EigCandidate } from './eig-order.ts';
import { tokenizeCommand } from './fast-gate.ts';

interface EarlyRedTask extends EigCandidate {
  readonly argv: readonly string[];
}

interface Outcome {
  readonly status: 'pass' | 'fail' | 'cancelled' | 'skipped';
  readonly code: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly output: string;
}

interface EarlyRedResult extends Outcome {
  readonly id: string;
  readonly ms: number;
  readonly eigPerMs: number;
}

interface EarlyRedOptions {
  readonly concurrency: number;
  readonly cwd: string;
  /** How long checks already running may go on after the first failure; 0 stops them at once. */
  readonly failFastBudgetMs: number;
  readonly changedFiles: readonly string[];
  readonly taskTimeoutMs?: number;
}

interface EarlyRedSummary {
  readonly ok: boolean;
  readonly firstRedId: string | null;
  readonly firstRedMs: number | null;
  readonly wallMs: number;
  readonly savedEstimatedMs: number;
  readonly results: readonly EarlyRedResult[];
}

const DEFAULT_TASK_TIMEOUT_MS = 300_000;
const KILL_ESCALATION_MS = 250;
const DEFAULT_DURATION_MS = 1000;
const USAGE = 'usage: siso ci early-red [--concurrency N] [--fail-fast-budget MS] [--json] [--changed PATH]... (--cmd "<command>" | --spec tasks.json)...\n';

function runTask(argv: readonly string[], cwd: string, stop: AbortSignal, timeout: number): Promise<Outcome> {
  return new Promise((done) => {
    const [bin = '', ...rest] = argv;
    const chunks: Buffer[] = [];
    let error: string | null = null;
    const child = spawn(bin, rest, { cwd, env: { ...process.env, TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] });
    // Not spawn's own `timeout`: Node leaves that timer running when the program does not exist, and we would sit it out.
    const limit = setTimeout(() => { child.kill('SIGKILL'); }, timeout);
    const onStop = (): void => {
      child.kill('SIGTERM');
      setTimeout(() => { child.kill('SIGKILL'); }, KILL_ESCALATION_MS).unref();
    };
    stop.addEventListener('abort', onStop);
    child.stdout.on('data', (b: Buffer) => { chunks.push(b); });
    child.stderr.on('data', (b: Buffer) => { chunks.push(b); });
    child.on('error', (e) => { error = e.message; });
    child.on('close', (code, signal) => {
      clearTimeout(limit);
      stop.removeEventListener('abort', onStop);
      const status = stop.aborted ? 'cancelled' : code === 0 && error === null ? 'pass' : 'fail';
      done({ status, code, signal, error, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

export async function runEarlyRed(tasks: readonly EarlyRedTask[], opts: EarlyRedOptions): Promise<EarlyRedSummary> {
  const stop = new AbortController();
  const t0 = performance.now();
  let firstRed: { readonly id: string; readonly ms: number } | null = null;
  let savedEstimatedMs = 0;

  const results = await mapBounded(orderByEig(tasks, opts.changedFiles), opts.concurrency, async ({ item, eigPerMs }): Promise<EarlyRedResult> => {
    if (firstRed !== null) {
      savedEstimatedMs += item.durationMs;
      return { id: item.id, status: 'skipped', code: null, signal: null, error: null, output: '', ms: 0, eigPerMs };
    }
    const started = performance.now();
    const outcome = await runTask(item.argv, opts.cwd, stop.signal, opts.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS);
    const ms = Math.round(performance.now() - started);
    if (outcome.status === 'cancelled') savedEstimatedMs += Math.max(0, item.durationMs - ms);
    if (outcome.status === 'fail' && firstRed === null) {
      firstRed = { id: item.id, ms: Math.round(performance.now() - t0) };
      if (opts.failFastBudgetMs === 0) stop.abort();
      else setTimeout(() => { stop.abort(); }, opts.failFastBudgetMs).unref();
    }
    return { id: item.id, ...outcome, ms, eigPerMs };
  });

  const red = firstRed as { readonly id: string; readonly ms: number } | null;
  return {
    ok: results.every((r) => r.status === 'pass'),
    firstRedId: red?.id ?? null,
    firstRedMs: red?.ms ?? null,
    wallMs: Math.round(performance.now() - t0),
    savedEstimatedMs,
    results,
  };
}

function loadSpecTasks(path: string): EarlyRedTask[] {
  const rows = parseJson(readFileSync(path, 'utf8'));
  if (!Array.isArray(rows)) throw new Error('early-red: spec must be a JSON array');
  return rows.map((row: unknown): EarlyRedTask => {
    if (!isRecord(row) || typeof row['id'] !== 'string' || typeof row['cmd'] !== 'string') {
      throw new Error('early-red: spec items require a string id and cmd');
    }
    const count = (key: string): number => (typeof row[key] === 'number' && row[key] > 0 ? row[key] : 0);
    const touched: readonly unknown[] = Array.isArray(row['touchedFiles']) ? row['touchedFiles'] : [];
    return {
      id: row['id'],
      argv: tokenizeCommand(row['cmd']),
      durationMs: count('durationMs') || DEFAULT_DURATION_MS,
      failures: count('failures'),
      runs: count('runs'),
      touchedFiles: touched.filter((v) => typeof v === 'string'),
    };
  });
}

function parseEarlyRedArgs(args: readonly string[], cwd: string): EarlyRedOptions & { readonly tasks: readonly EarlyRedTask[]; readonly json: boolean } {
  const { values } = parseArgs({
    args: [...args],
    options: {
      cmd: { type: 'string', multiple: true, default: [] },
      spec: { type: 'string', multiple: true, default: [] },
      changed: { type: 'string', multiple: true, default: [] },
      concurrency: { type: 'string', default: '1' },
      'fail-fast-budget': { type: 'string', default: '0' },
      json: { type: 'boolean', default: false },
    },
  });
  if (!/^[1-9]\d*$/.test(values.concurrency)) throw new Error('early-red: --concurrency must be a positive integer');
  if (!/^\d+$/.test(values['fail-fast-budget'])) throw new Error('early-red: --fail-fast-budget must be a non-negative integer');
  const tasks = [
    ...values.cmd.map((cmd) => ({ id: cmd, argv: tokenizeCommand(cmd), durationMs: DEFAULT_DURATION_MS })),
    ...values.spec.flatMap((path) => loadSpecTasks(resolve(cwd, path))),
  ];
  if (tasks.length === 0) throw new Error('early-red: provide at least one --cmd or a --spec with a task');
  return {
    tasks, cwd, json: values.json, changedFiles: values.changed,
    concurrency: Number(values.concurrency), failFastBudgetMs: Number(values['fail-fast-budget']),
  };
}

function formatReport(s: EarlyRedSummary): string {
  const failures = s.results.filter((r) => r.status === 'fail').flatMap((r) => {
    const why = r.error ?? (r.signal === null ? `exit ${r.code}` : `killed by ${r.signal}`);
    return [`::error::early-red: ${r.id} FAILED (${why}, ${r.ms} ms)`, r.output.trimEnd()];
  });
  const rows = s.results.map((r) => `early-red: ${r.status.padEnd(9)} ${r.ms} ms  ${r.id}`);
  const verdict = s.ok
    ? `GREEN (${s.results.length} passed in ${s.wallMs} ms)`
    : `RED first=${s.firstRedId} at ${s.firstRedMs} ms (about ${s.savedEstimatedMs} ms not run)`;
  return `${[...failures, ...rows, `early-red: ${verdict}`].join('\n')}\n`;
}

/** Exit: 0 every check passed, 1 one failed, 2 bad usage. */
export async function earlyRedMain(
  argv: readonly string[], cwd: string, out: (s: string) => void, err: (s: string) => void,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) { out(USAGE); return 0; }
  let parsed: ReturnType<typeof parseEarlyRedArgs>;
  try { parsed = parseEarlyRedArgs(argv, cwd); } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const summary = await runEarlyRed(parsed.tasks, parsed);
  out(parsed.json ? `${JSON.stringify({ schema: 'siso.early-red/1', ...summary })}\n` : formatReport(summary));
  return summary.ok ? 0 : 1;
}
