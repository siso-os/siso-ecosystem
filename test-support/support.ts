// Shared test helpers. Every temp dir is registered for removal with t.after, so a green or red run leaves
// nothing behind in the OS temp dir (support.test.ts proves it).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

export const TMP_PREFIX = 'siso-bedrock-';
/** Narrow `T | undefined | null` to `T` in a test, failing with a clear message instead of a non-null assertion. */
export function must<T>(value: T | null | undefined, what = 'value'): T {
  if (value === undefined || value === null) throw new Error(`test expected ${what} to be present`);
  return value;
}

export const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function makeTmp(t: TestContext, label = 't'): string {
  const dir = mkdtempSync(join(tmpdir(), `${TMP_PREFIX}${label}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Write files (string bodies verbatim, objects as pretty JSON) under dir, creating parents. */
export function put(dir: string, files: Readonly<Record<string, string | Readonly<Record<string, unknown>> | readonly unknown[]>>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`);
  }
}

export interface Ran { readonly status: number; readonly stdout: string; readonly stderr: string }

const wrap = (r: SpawnSyncReturns<string>): Ran => ({ status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr });

/** Run a kit script (a .ts file run natively by node) with arguments. */
export function runTs(script: string, args: readonly string[], opts: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}): Ran {
  const env = { ...process.env, ...opts.env };
  delete env['NODE_TEST_CONTEXT'];
  return wrap(spawnSync(process.execPath, [join(KIT_ROOT, script), ...args], { encoding: 'utf8', cwd: opts.cwd ?? KIT_ROOT, env, ...(opts.input === undefined ? {} : { input: opts.input }) }));
}

