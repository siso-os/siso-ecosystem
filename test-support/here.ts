import { AsyncLocalStorage } from 'node:async_hooks';
import { mock } from 'node:test';
import type { Ran } from './support.ts';

const asked = new AsyncLocalStorage<Pick<Ran, 'stdout' | 'stderr'>>();

/** Calls a command's `main` without a process of its own: its exit code and what it prints. What anybody else writes meanwhile goes on: the test
 *  runner sends bytes, or lines of text when the file runs without `--test` or shares one process with others. */
export async function here(main: (argv: readonly string[]) => number | Promise<number>, ...argv: readonly string[]): Promise<Ran> {
  const said = { stdout: '', stderr: '' }, mocks = (['stdout', 'stderr'] as const).map((name) => {
    const out = process[name], real = out.write.bind(out);
    return mock.method(out, 'write', (d: string | Uint8Array): boolean => {
      if (typeof d !== 'string' || asked.getStore() !== said) return real(d);
      said[name] += d;
      return true;
    });
  });
  try { return { status: await asked.run(said, async () => main(argv)), ...said }; } finally { for (const m of mocks) m.mock.restore(); }
}
