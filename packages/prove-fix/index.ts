// Proves a fix: runs one test on the commit before and the commit after, and wants it to fail first and pass second, every time.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, verdict, type Run } from './classify.ts';
import { addTest, commit, environment, rootOf, snapshot } from './snapshot.ts';

export { classify, verdict };
export { classifyRun, missingTests, tapNames } from './classify.ts';

export interface Options {
  readonly repo: string;
  readonly base: string;
  readonly head: string | null;
  readonly test: string;
  readonly testFiles: readonly string[];
  readonly name: string;
  readonly timeoutMs: number;
  readonly runs?: number;
}

// The test is a trusted shell command. Bound the whole process group, including test workers.
function run(cwd: string, options: Options): Promise<Run> {
  return new Promise((done) => {
    const child = spawn('/bin/sh', ['-c', options.test], { cwd, detached: true, env: environment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', problem = '';
    const stop = (reason: string): void => {
      problem = reason;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
    const read = (chunk: string): void => {
      output += chunk;
      if (output.length > 4 * 1024 * 1024) stop('output limit exceeded');
    };
    child.stdout.setEncoding('utf8').on('data', read);
    child.stderr.setEncoding('utf8').on('data', read);
    child.on('error', (error) => { problem = error.message; });
    child.on('close', (status) => {
      clearTimeout(timer);
      done(problem ? { output, status, problem } : { output, status });
    });
  });
}

async function runSide(cwd: string, options: Options, runs: number, want: 'fail' | 'pass') {
  let first: ReturnType<typeof classify> | null = null;
  for (let i = 0; i < runs; i++) {
    const current = classify(await run(cwd, options));
    if (first === null) first = current;
    if (current.outcome !== want) return { ...current, flaky: i > 0 };
  }
  return { ...(first as ReturnType<typeof classify>), flaky: false };
}

export async function proveFix(options: Options) {
  const repo = rootOf(options.repo);
  const before = commit(repo, options.base), after = options.head === null ? null : commit(repo, options.head);
  if (before === after) throw new Error('base and head resolve to the same commit');
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647) {
    throw new Error('invalid timeout');
  }
  const runs = options.runs ?? 1;
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 20) throw new Error('invalid runs (expected 1..20)');
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'prove-fix-'));
  try {
    const oldRoot = join(dir, 'a'), newRoot = join(dir, 'b');
    mkdirSync(oldRoot);
    mkdirSync(newRoot);
    const old = join(oldRoot, 'repo'), current = join(newRoot, 'repo');
    snapshot(repo, old, before);
    snapshot(repo, current, after);
    for (const file of options.testFiles) addTest(current, old, file);
    const baseRun = await runSide(old, options, runs, 'fail');
    const headRun = await runSide(current, options, runs, 'pass');
    const base = { sha: before, ...baseRun };
    const head = { sha: after, ...headRun };
    const result = baseRun.flaky
      ? ({ exit: 1, reason: 'flaky-base' } as const)
      : headRun.flaky
        ? ({ exit: 1, reason: 'flaky-head' } as const)
        : verdict(base, head);
    return { schema: 'siso.prove-fix-report/1', name: options.name, ...result, proven: result.exit === 0, base, head } as const;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
