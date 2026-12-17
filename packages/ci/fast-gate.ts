// Shell-free parallel gate runner (`siso ci parallel`).
// Refuses unquoted shell operators (| & ; < > $ ` ( ) \) so no command can smuggle `|| true`.
import { spawn } from 'node:child_process';

export interface GateTask {
  readonly label: string;
  readonly argv: readonly string[];
}

export interface GateTaskResult {
  readonly label: string;
  readonly code: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly ms: number;
  readonly output: string;
  readonly ok: boolean;
}

export interface ParallelSummary {
  readonly ok: boolean;
  readonly wallMs: number;
  readonly serialMs: number;
  readonly results: readonly GateTaskResult[];
}

const OPERATORS = new Set(['|', '&', ';', '<', '>', '$', '`', '(', ')', '\\']);

/** Split one command into argv without invoking a shell; refuses unquoted shell operators. */
export function tokenizeCommand(command: string): string[] {
  const out: string[] = [];
  let cur = '', inWord = false, quote: '"' | "'" | null = null;
  for (const ch of command) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue; }
    if (/\s/.test(ch)) { if (inWord) { out.push(cur); cur = ''; inWord = false; } continue; }
    if (OPERATORS.has(ch)) throw new Error(`parallel: unquoted shell operator "${ch}" in: ${command}`);
    cur += ch;
    inWord = true;
  }
  if (quote !== null) throw new Error(`parallel: unterminated ${quote} quote in: ${command}`);
  if (inWord) out.push(cur);
  if (out.length === 0) throw new Error('parallel: empty --cmd');
  return out;
}

export function parseParallelArgs(args: readonly string[]): { readonly tasks: readonly GateTask[]; readonly concurrency: number } {
  const tasks: GateTask[] = [];
  let concurrency = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const eq = a.indexOf('=');
    const [flag, inline] = eq > 0 && a.startsWith('--') ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
    const val = (): string => {
      const v = inline ?? args[++i];
      if (v === undefined) throw new Error(`parallel: ${flag} needs a value`);
      return v;
    };
    if (flag === '--cmd') {
      const cmd = val();
      tasks.push({ label: cmd.trim(), argv: tokenizeCommand(cmd) });
    } else if (flag === '--concurrency') {
      const v = val();
      if (!/^[1-9]\d*$/.test(v)) throw new Error(`parallel: --concurrency must be a positive integer, got "${v}"`);
      concurrency = Number(v);
    } else {
      throw new Error(`parallel: unknown argument "${a}"`);
    }
  }
  if (tasks.length === 0) throw new Error('parallel: no --cmd given');
  return { tasks, concurrency: concurrency || tasks.length };
}

function runOne(task: GateTask, cwd: string, track: (kill: (s: NodeJS.Signals) => void) => () => void): Promise<GateTaskResult> {
  const t0 = performance.now();
  const chunks: Buffer[] = [];
  return new Promise((done) => {
    const [bin, ...rest] = task.argv;
    let error: string | null = null;
    const child = spawn(bin ?? '', rest, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    const untrack = track((s) => { child.kill(s); });
    child.stdout.on('data', (b: Buffer) => { chunks.push(b); });
    child.stderr.on('data', (b: Buffer) => { chunks.push(b); });
    child.on('error', (e) => { error = e.message; });
    child.on('close', (code, signal) => {
      untrack();
      const ok = error === null && signal === null && code === 0;
      done({ label: task.label, code, signal, error, ms: performance.now() - t0, output: Buffer.concat(chunks).toString('utf8'), ok });
    });
  });
}

/** Run every independent command concurrently (bounded by `concurrency`), wait for all, fail closed on any red. */
export async function runParallelGates(
  tasks: readonly GateTask[],
  opts: { readonly concurrency?: number; readonly cwd?: string } = {},
): Promise<ParallelSummary> {
  if (tasks.length === 0) throw new Error('parallel: no tasks');
  const limit = Math.max(1, opts.concurrency ?? tasks.length);
  const cwd = opts.cwd ?? process.cwd();
  const live = new Set<(s: NodeJS.Signals) => void>();
  const forward = (s: NodeJS.Signals): void => { for (const k of live) k(s); };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  const track = (k: (s: NodeJS.Signals) => void): (() => void) => { live.add(k); return () => { live.delete(k); }; };
  const results: GateTaskResult[] = [];
  let next = 0;
  const t0 = performance.now();
  const worker = async (): Promise<void> => {
    const i = next++;
    const t = tasks[i];
    if (t === undefined) return;
    results[i] = await runOne(t, cwd, track);
    await worker();
  };
  try {
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
  }
  const wallMs = performance.now() - t0;
  const ok = results.length === tasks.length && results.every((r) => r?.ok === true);
  return { ok, wallMs, serialMs: results.reduce((s, r) => s + r.ms, 0), results };
}

const why = (r: GateTaskResult): string =>
  (r.error !== null ? `could not start: ${r.error}` : r.signal !== null ? `killed by ${r.signal}` : `exit ${r.code}`);

export function formatParallelReport(s: ParallelSummary): string {
  const lines: string[] = [];
  for (const r of s.results) {
    if (r.ok) lines.push(`::group::${r.label} (${Math.round(r.ms)} ms)`, r.output.trimEnd(), '::endgroup::');
    else lines.push(`::error::parallel: ${r.label} failed (${why(r)}, ${Math.round(r.ms)} ms); full output follows`, r.output.trimEnd());
  }
  for (const r of s.results) {
    lines.push(`parallel: ${r.ok ? 'ok  ' : 'FAIL'} ${String(Math.round(r.ms)).padStart(6)} ms  ${r.label}${r.ok ? '' : `  (${why(r)})`}`);
  }
  const failed = s.results.filter((r) => !r.ok).length;
  const tail = s.ok ? 'green' : `RED, ${failed} of ${s.results.length} failed`;
  lines.push(`parallel: ${tail}; wall ${Math.round(s.wallMs)} ms for ${Math.round(s.serialMs)} ms of task time`);
  return `${lines.join('\n')}\n`;
}

export async function parallelMain(argv: readonly string[], cwd: string, out: (s: string) => void): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    out('usage: siso ci parallel [--concurrency N] --cmd "<command>" [--cmd "<command>"]...\n');
    return 0;
  }
  let parsed: ReturnType<typeof parseParallelArgs>;
  try { parsed = parseParallelArgs(argv); } catch (e) { out(`${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const summary = await runParallelGates(parsed.tasks, { concurrency: parsed.concurrency, cwd });
  out(formatParallelReport(summary));
  return summary.ok ? 0 : 1;
}
