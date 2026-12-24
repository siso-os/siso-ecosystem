import { mock } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-ach-mutate.ts');
export type Ran = { status: number | null; stdout: string; stderr: string };
class Exit extends Error { readonly code: number; constructor(code: number) { super(`exit ${String(code)}`); this.code = code; } }
let runs = 0;
const exitCode = (): number => Number(process.exitCode ?? 0);
/** The runner itself, evaluated afresh in this process: its libraries load once here, not once per run. */
export async function call(env: Record<string, string>, args: readonly string[]): Promise<Ran> {
  const was = { argv: process.argv, exitCode: process.exitCode, env: { ...process.env } }, out: string[] = [], err: string[] = [];
  const log = mock.method(console, 'log', (s: string) => { out.push(s); }), error = mock.method(console, 'error', (s: string) => { err.push(s); });
  const signals = (['SIGINT', 'SIGTERM'] as const).map((name) => [name, new Set(process.listeners(name))] as const);
  process.argv = [process.execPath, CLI, ...args];
  const exit = mock.method(process, 'exit', (code?: number) => { throw new Exit(code ?? 0); });
  process.exitCode = undefined;
  Object.assign(process.env, env);
  let status: number;
  try { await import(`${pathToFileURL(CLI).href}?run=${String(++runs)}`); status = exitCode(); }
  catch (e) { if (!(e instanceof Exit)) throw e; status = e.code; }
  finally {
    for (const m of [log, error, exit]) m.mock.restore();
    Object.assign(process, { argv: was.argv, exitCode: was.exitCode });
    for (const k of Object.keys(env)) { if (was.env[k] === undefined) delete process.env[k]; else process.env[k] = was.env[k]; }
    for (const [name, had] of signals) for (const l of process.listeners(name)) if (!had.has(l)) process.removeListener(name, l);
  }
  return { status, stdout: `${out.join('\n')}\n`, stderr: err.join('\n') };
}
