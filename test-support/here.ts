import { mock } from 'node:test';
import type { Ran } from './support.ts';

/** Calls a command's `main` without a process of its own: its exit code and what it prints. The test runner writes bytes here, and those go on. */
export async function here(main: (argv: readonly string[]) => number | Promise<number>, ...argv: readonly string[]): Promise<Ran> {
  const said = { stdout: '', stderr: '' }, mocks = (['stdout', 'stderr'] as const).map((name) => {
    const out = process[name], real = out.write.bind(out);
    return mock.method(out, 'write', (d: string | Uint8Array): boolean => {
      if (typeof d !== 'string') return real(d);
      said[name] += d;
      return true;
    });
  });
  try { return { status: await main(argv), ...said }; } finally { for (const m of mocks) m.mock.restore(); }
}
