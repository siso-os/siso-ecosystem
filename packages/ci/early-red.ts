// Deterministic early-red CI runner: orders tasks by EIG/ms and short-circuits remaining expensive shards
// once a hard red verdict is proved (with optional --fail-fast-budget diagnostic window), zero false greens.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts';
import { scoreEigCandidates, type EigCandidate, type EigOrderOptions } from './eig-order.ts';
import { tokenizeCommand } from './fast-gate.ts';

export interface EarlyRedTask extends EigCandidate {
  readonly argv: readonly string[];
}

export type EarlyRedTaskStatus = 'pass' | 'fail' | 'cancelled' | 'skipped';

export interface EarlyRedTaskResult {
  readonly id: string;
  readonly status: EarlyRedTaskStatus;
  readonly ok: boolean;
  readonly code: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly ms: number;
  readonly output: string;
  readonly eigPerMs: number;
}

export interface EarlyRedExecOutcome {
  readonly ok: boolean;
  readonly code: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly output: string;
  readonly cancelled?: boolean;
}

export type EarlyRedExecutor = (
  task: EarlyRedTask,
  ctx: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal; readonly timeoutMs: number },
) => Promise<EarlyRedExecOutcome>;

export interface EarlyRedOptions {
  readonly concurrency?: number;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Grace window (ms) after first hard red before aborting remaining in-flight shards (default 0 = immediate). */
  readonly failFastBudgetMs?: number;
  readonly taskTimeoutMs?: number;
  readonly changedFiles?: readonly string[];
  readonly eigOptions?: Omit<EigOrderOptions, 'changedFiles'>;
  readonly runner?: EarlyRedExecutor;
}

export interface EarlyRedSummary {
  readonly ok: boolean;
  readonly shortCircuited: boolean;
  readonly firstRedId: string | null;
  readonly firstRedMs: number | null;
  readonly wallMs: number;
  readonly savedEstimatedMs: number;
  readonly failFastBudgetMs: number;
  readonly results: readonly EarlyRedTaskResult[];
}

export interface ParsedEarlyRedArgs {
  readonly tasks: readonly EarlyRedTask[];
  readonly concurrency: number;
  readonly failFastBudgetMs: number;
  readonly changedFiles: readonly string[];
  readonly json: boolean;
}

const DEFAULT_TASK_TIMEOUT_MS = 300_000;
const KILL_ESCALATION_MS = 250;

function spawnTask(
  task: EarlyRedTask,
  ctx: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly signal: AbortSignal; readonly timeoutMs: number },
): Promise<EarlyRedExecOutcome> {
  return new Promise((done) => {
    const [bin, ...rest] = task.argv;
    if (!bin) {
      done({ ok: false, code: null, signal: null, error: 'empty command argv', output: '' });
      return;
    }
    if (ctx.signal.aborted) {
      done({ ok: false, code: null, signal: 'SIGTERM', error: null, output: '', cancelled: true });
      return;
    }
    const chunks: Buffer[] = [];
    let error: string | null = null;
    let cancelled = false;
    let escalate: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(bin, rest, {
      cwd: ctx.cwd,
      env: ctx.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      timeout: ctx.timeoutMs,
    });
    const onAbort = (): void => {
      cancelled = true;
      child.kill('SIGTERM');
      escalate = setTimeout(() => { child.kill('SIGKILL'); }, KILL_ESCALATION_MS);
      escalate.unref();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (b: Buffer) => { chunks.push(b); });
    child.stderr.on('data', (b: Buffer) => { chunks.push(b); });
    child.on('error', (e) => { error = e.message; });
    child.on('close', (code, signal) => {
      ctx.signal.removeEventListener('abort', onAbort);
      if (escalate !== undefined) clearTimeout(escalate);
      const ok = !cancelled && error === null && signal === null && code === 0;
      done({
        ok,
        code,
        signal,
        error,
        output: Buffer.concat(chunks).toString('utf8'),
        cancelled,
      });
    });
  });
}

/**
 * Execute tasks in EIG/ms order and short-circuit remaining shards once a hard red verdict is proved.
 * Guarantees 0 false greens: ok is true ONLY when every task executed and returned ok=true.
 */
export async function runEarlyRed(
  tasks: readonly EarlyRedTask[],
  opts: EarlyRedOptions = {},
): Promise<EarlyRedSummary> {
  if (tasks.length === 0) throw new Error('early-red: no tasks');
  const failFastBudgetMs = opts.failFastBudgetMs !== undefined && opts.failFastBudgetMs >= 0
    ? opts.failFastBudgetMs
    : 0;
  const taskTimeoutMs = opts.taskTimeoutMs !== undefined && opts.taskTimeoutMs > 0
    ? opts.taskTimeoutMs
    : DEFAULT_TASK_TIMEOUT_MS;
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? { ...process.env, TZ: 'UTC' };
  const runner = opts.runner ?? spawnTask;

  const scored = scoreEigCandidates(tasks, { ...opts.eigOptions, changedFiles: opts.changedFiles ?? [] });
  const taskBuckets = new Map<string, EarlyRedTask[]>();
  for (const t of tasks) {
    const list = taskBuckets.get(t.id);
    if (list) list.push(t);
    else taskBuckets.set(t.id, [t]);
  }
  const ordered: { readonly task: EarlyRedTask; readonly eigPerMs: number }[] = [];
  for (const s of scored) {
    const next = taskBuckets.get(s.id)?.shift();
    if (next !== undefined) ordered.push({ task: next, eigPerMs: s.eigPerMs });
  }

  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 1, ordered.length));
  const abortController = new AbortController();
  const t0 = performance.now();

  let hardRed = false;
  let firstRedId: string | null = null;
  let firstRedMs: number | null = null;
  let shortCircuited = false;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;

  const triggerShortCircuit = (): void => {
    if (abortController.signal.aborted) return;
    if (failFastBudgetMs === 0) {
      abortController.abort();
    } else if (budgetTimer === undefined) {
      budgetTimer = setTimeout(() => {
        abortController.abort();
      }, failFastBudgetMs);
      budgetTimer.unref();
    }
  };

  let results: EarlyRedTaskResult[] = [];
  try {
    results = await mapBounded(ordered, concurrency, async (entry): Promise<EarlyRedTaskResult> => {
      if (hardRed) {
        shortCircuited = true;
        return {
          id: entry.task.id,
          status: 'skipped',
          ok: false,
          code: null,
          signal: null,
          error: 'short-circuited after hard red',
          ms: 0,
          output: '',
          eigPerMs: entry.eigPerMs,
        };
      }
      const taskStart = performance.now();
      let outcome: EarlyRedExecOutcome;
      try {
        outcome = await runner(entry.task, {
          cwd,
          env,
          signal: abortController.signal,
          timeoutMs: taskTimeoutMs,
        });
      } catch (e) {
        outcome = {
          ok: false,
          code: null,
          signal: null,
          error: e instanceof Error ? e.message : String(e),
          output: '',
        };
      }
      const elapsed = Number((performance.now() - taskStart).toFixed(3));
      const wasCancelled = outcome.cancelled === true || (abortController.signal.aborted && !outcome.ok && hardRed);
      const status: EarlyRedTaskStatus = outcome.ok ? 'pass' : wasCancelled ? 'cancelled' : 'fail';
      if (wasCancelled) shortCircuited = true;
      if (status === 'fail' && !hardRed) {
        hardRed = true;
        firstRedId = entry.task.id;
        firstRedMs = Number((performance.now() - t0).toFixed(3));
        triggerShortCircuit();
      }
      return {
        id: entry.task.id,
        status,
        ok: status === 'pass',
        code: outcome.code,
        signal: outcome.signal,
        error: outcome.error,
        ms: elapsed,
        output: outcome.output,
        eigPerMs: entry.eigPerMs,
      };
    });
  } finally {
    if (budgetTimer !== undefined) clearTimeout(budgetTimer);
  }

  const wallMs = Number((performance.now() - t0).toFixed(3));
  let savedEstimatedMs = 0;
  for (let i = 0; i < ordered.length; i++) {
    const r = results[i];
    const item = ordered[i];
    if (r && item && (r.status === 'skipped' || r.status === 'cancelled')) {
      savedEstimatedMs += Math.max(0, item.task.durationMs - r.ms);
    }
  }
  const ok = results.length === ordered.length && results.every((r) => r.status === 'pass' && r.ok === true);

  return {
    ok,
    shortCircuited,
    firstRedId,
    firstRedMs,
    wallMs,
    savedEstimatedMs: Number(savedEstimatedMs.toFixed(3)),
    failFastBudgetMs,
    results,
  };
}

function loadSpecTasks(specPath: string, cwd: string): EarlyRedTask[] {
  const full = resolve(cwd, specPath);
  if (!existsSync(full)) throw new Error(`early-red: spec file not found: ${specPath}`);
  const parsed = parseJson(readFileSync(full, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('early-red: spec must be a non-empty JSON array');
  }
  const out: EarlyRedTask[] = [];
  for (const row of parsed) {
    if (!isRecord(row)) throw new Error('early-red: each spec item must be an object');
    const id = typeof row['id'] === 'string' && row['id'].trim() !== '' ? row['id'].trim() : '';
    const cmd = typeof row['cmd'] === 'string' && row['cmd'].trim() !== '' ? row['cmd'].trim() : '';
    const durationMs = typeof row['durationMs'] === 'number' && row['durationMs'] > 0 ? row['durationMs'] : 1000;
    const failures = typeof row['failures'] === 'number' && row['failures'] >= 0 ? row['failures'] : 0;
    const runs = typeof row['runs'] === 'number' && row['runs'] >= 0 ? row['runs'] : 0;
    const rawTouched = row['touchedFiles'];
    const touchedFiles = Array.isArray(rawTouched)
      ? rawTouched.filter((v): v is string => typeof v === 'string')
      : undefined;
    if (!id || !cmd) throw new Error('early-red: spec items require non-empty string id and cmd');
    out.push({
      id,
      argv: tokenizeCommand(cmd),
      durationMs,
      failures,
      runs,
      ...(touchedFiles !== undefined ? { touchedFiles } : {}),
    });
  }
  return out;
}

export function parseEarlyRedArgs(args: readonly string[], cwd = process.cwd()): ParsedEarlyRedArgs {
  const tasks: EarlyRedTask[] = [];
  const changedFiles: string[] = [];
  let concurrency = 1;
  let failFastBudgetMs = 0;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const eq = a.indexOf('=');
    const [flag, inline] = eq > 0 && a.startsWith('--') ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
    const val = (): string => {
      const v = inline ?? args[++i];
      if (v === undefined) throw new Error(`early-red: ${flag} needs a value`);
      return v;
    };
    if (flag === '--cmd') {
      const cmd = val().trim();
      tasks.push({ id: cmd, argv: tokenizeCommand(cmd), durationMs: 1000 });
    } else if (flag === '--spec') {
      tasks.push(...loadSpecTasks(val(), cwd));
    } else if (flag === '--concurrency') {
      const v = val();
      if (!/^[1-9]\d*$/.test(v)) throw new Error(`early-red: --concurrency must be a positive integer, got "${v}"`);
      concurrency = Number(v);
    } else if (flag === '--fail-fast-budget') {
      const v = val();
      if (!/^\d+$/.test(v)) throw new Error(`early-red: --fail-fast-budget must be a non-negative integer ms, got "${v}"`);
      failFastBudgetMs = Number(v);
    } else if (flag === '--changed') {
      changedFiles.push(val());
    } else if (flag === '--json') {
      json = true;
    } else {
      throw new Error(`early-red: unknown argument "${a}"`);
    }
  }
  if (tasks.length === 0) throw new Error('early-red: provide at least one --cmd or --spec');
  return { tasks, concurrency, failFastBudgetMs, changedFiles, json };
}

export function formatEarlyRedReport(summary: EarlyRedSummary): string {
  const lines: string[] = [];
  for (const r of summary.results) {
    if (r.status === 'fail') {
      const detail = r.error ?? (r.signal !== null ? `killed by ${r.signal}` : `exit ${r.code}`);
      lines.push(`::error::early-red: ${r.id} FAILED (${detail}, ${Math.round(r.ms)} ms)`);
      if (r.output.trim() !== '') lines.push(r.output.trimEnd());
    }
  }
  for (const r of summary.results) {
    const tag = r.status.toUpperCase().padEnd(9);
    lines.push(`early-red: ${tag} ${String(Math.round(r.ms)).padStart(6)} ms  eig=${r.eigPerMs.toFixed(6)}  ${r.id}`);
  }
  const verdict = summary.ok
    ? `GREEN (${summary.results.length} passed, wall ${Math.round(summary.wallMs)} ms)`
    : `RED first=${summary.firstRedId ?? 'unknown'} at ${Math.round(summary.firstRedMs ?? summary.wallMs)} ms`
      + ` (shortCircuited=${String(summary.shortCircuited)}, savedEst=${Math.round(summary.savedEstimatedMs)} ms)`;
  lines.push(`early-red: ${verdict}`);
  return `${lines.join('\n')}\n`;
}

export async function earlyRedMain(
  argv: readonly string[],
  cwd: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(
      'usage: siso ci early-red [--concurrency N] [--fail-fast-budget MS] [--changed PATH]... [--json] '
      + '(--cmd "<command>" | --spec tasks.json)...\n',
    );
    return 0;
  }
  let parsed: ParsedEarlyRedArgs;
  try {
    parsed = parseEarlyRedArgs(argv, cwd);
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const summary = await runEarlyRed(parsed.tasks, {
    concurrency: parsed.concurrency,
    cwd,
    failFastBudgetMs: parsed.failFastBudgetMs,
    changedFiles: parsed.changedFiles,
  });
  if (parsed.json) out(`${JSON.stringify({ schema: 'siso.early-red/1', ...summary })}\n`);
  else out(formatEarlyRedReport(summary));
  return summary.ok ? 0 : 1;
}
