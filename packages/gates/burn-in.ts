// Birth-time 20x flake burn-in gate: runs a test target N times with bounded concurrency under TZ=UTC
// and rejects any target that exhibits even a single non-deterministic failure.
import { spawn } from 'node:child_process';
import { mapBounded } from '../contract/contract.api.ts';

export interface BurnInOptions {
  readonly runs?: number;
  readonly concurrency?: number;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface BurnInRun {
  readonly run: number;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly stderrTail: string;
}

export interface BurnInReceipt {
  readonly schema: 'siso.burn-in/1';
  readonly command: readonly string[];
  readonly runs: number;
  readonly passed: number;
  readonly failed: number;
  readonly flaky: boolean;
  readonly ok: boolean;
  readonly maxDurationMs: number;
  readonly details: readonly BurnInRun[];
}

function execOnce(cmd: string, args: readonly string[], run: number, opts: BurnInOptions): Promise<BurnInRun> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(cmd, [...args], {
      cwd: opts.cwd ?? process.cwd(),
      env: { ...process.env, TZ: 'UTC', ...opts.env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const chunks: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const exitCode = code ?? 1;
      const stderrTail = Buffer.concat(chunks).toString('utf8').slice(-400);
      resolve({ run, ok: exitCode === 0, exitCode, durationMs: Number((performance.now() - t0).toFixed(1)), stderrTail });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ run, ok: false, exitCode: 1, durationMs: Number((performance.now() - t0).toFixed(1)), stderrTail: err.message });
    });
  });
}

export async function runBurnIn(cmd: string, args: readonly string[], opts: BurnInOptions = {}): Promise<BurnInReceipt> {
  const runs = Math.max(1, opts.runs ?? 20);
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 2, 8));
  const indices = Array.from({ length: runs }, (_, i) => i + 1);
  const details = await mapBounded(indices, concurrency, (run) => execOnce(cmd, args, run, opts));
  const passed = details.filter((d) => d.ok).length;
  const failed = runs - passed;
  const flaky = passed > 0 && failed > 0;
  const maxDurationMs = details.reduce((m, d) => Math.max(m, d.durationMs), 0);
  return {
    schema: 'siso.burn-in/1',
    command: [cmd, ...args],
    runs,
    passed,
    failed,
    flaky,
    ok: failed === 0,
    maxDurationMs,
    details,
  };
}
