// Runs two shell commands interleaved, capturing exit code AND output. stdio is never ignored: a command that
// exits 0 having done nothing, or exits 127 because it does not exist, must be visible in the receipt.
import { spawnSync } from 'node:child_process';

export interface Timed { readonly ms: number; readonly code: number; readonly output: string }
export interface RunOpts { readonly cwd?: string; readonly timeoutMs?: number }
export type Runner = (cmd: string, opts: RunOpts) => Timed;

const CAP = 4096;

export const timeCommand: Runner = (cmd, opts) => {
  const t0 = process.hrtime.bigint();
  const r = spawnSync('sh', ['-c', cmd], { ...(opts.cwd ? { cwd: opts.cwd } : {}), encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000, killSignal: 'SIGKILL', maxBuffer: 8 << 20 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const timedOut = r.error !== undefined && 'code' in r.error && r.error.code === 'ETIMEDOUT';
  const code = timedOut ? 124 : r.status ?? (r.signal ? 128 : 127);
  return { ms: Math.round(ms * 100) / 100, code, output: `${r.stdout ?? ''}${r.stderr ?? ''}`.slice(-CAP) };
};

/** Pairs run (B,C), (C,B), (B,C)...: drift and warm-up hit both arms equally and neither always goes first. */
export function compareInterleaved(baselineCmd: string, candidateCmd: string, runs: number, opts: RunOpts, runner: Runner = timeCommand): { baseline: Timed[]; candidate: Timed[] } {
  const baseline: Timed[] = [];
  const candidate: Timed[] = [];
  for (let i = 0; i < runs; i++) {
    const order: [string, Timed[]][] = i % 2 === 0 ? [[baselineCmd, baseline], [candidateCmd, candidate]] : [[candidateCmd, candidate], [baselineCmd, baseline]];
    for (const [cmd, acc] of order) acc.push(runner(cmd, opts));
  }
  return { baseline, candidate };
}
