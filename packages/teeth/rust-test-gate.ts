import { spawnSync } from 'node:child_process';
import { verifyInventory } from '../truth/evidence-ledger/index.ts';

const cargoTest = ['test', '--workspace', '--locked', '--offline', '--'] as const;

/** Cargo owns the flags before the separator. libtest must run even #[ignore] tests. */
export function rustTestArgs(): string[] {
  return [...cargoTest, '--include-ignored'];
}

/** Run from a trusted Cargo workspace. Pin every libtest path once across all targets.
 * Discovery compares the entire terse listing to the validated names before execution. */
export function runRustTestGate(cwd: string, expectedTests: readonly string[], timeoutMs = 120_000): readonly string[] {
  for (const name of expectedTests) {
    if (name.split('::').some(part => part === '_' || !/^[_\p{XID_Start}]\p{XID_Continue}*$/u.test(part))) {
      throw new Error('Invalid Rust test identifier');
    }
  }
  const tests = verifyInventory(expectedTests, { executable: 'cargo', args: cargoTest, cwd, format: 'libtest', timeoutMs });
  const run = spawnSync('cargo', rustTestArgs(), {
    cwd, timeout: timeoutMs, killSignal: 'SIGKILL', env: { ...process.env, TZ: 'UTC' }, stdio: 'ignore',
  });
  if (run.error || run.signal || run.status !== 0) {
    throw new Error(`Rust test execution failed (${run.signal ?? `exit ${run.status}`})`, { cause: run.error });
  }
  return tests;
}

export class LoopBudgetError extends Error {
  override name = 'LoopBudgetError';
}

/** Create one budget per loop entry and tick before each iteration. */
export class LoopBudget {
  readonly limit: number;
  #ticks = 0;

  constructor(baselineIters: number) {
    const scaled = 1_000 * baselineIters;
    if (!Number.isSafeInteger(baselineIters) || baselineIters < 0 || !Number.isSafeInteger(scaled)) {
      throw new RangeError('Invalid baseline iteration count');
    }
    this.limit = Math.max(10_000, scaled);
  }

  get exceeded(): boolean {
    return this.#ticks > this.limit;
  }

  tick(): void {
    this.#ticks++;
    if (this.exceeded) throw new LoopBudgetError(`Loop exceeded ${this.limit} iterations`);
  }
}
